import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { resolveCliSession } from '../auth/cli-session.ts';
import { createArgvPinner, pinProfileArgv, pinProfileInProse } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import { installBundledSkill } from '../commands/skill-command.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import {
    connectIntegration,
    DEFAULT_CONNECT_POLL_INTERVAL_SECONDS,
    DEFAULT_CONNECT_TIMEOUT_SECONDS,
} from '../integrations/integration-connect.ts';
import { listIntegrations, type IntegrationRow } from '../integrations/integration-list.ts';
import { installMcpHost, mcpHosts, type McpHost } from '../mcp/host-config.ts';
import { askChecklist, type ChecklistItem } from '../output/checklist-prompt.ts';
import { dim, plain } from '../output/styled-text.ts';
import { renderArgv } from '../output/text-render.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';
import { nameCodingAgent } from './agent-names.ts';
import { listMcpChoices, listSkillChoices } from './coding-agents.ts';
import type { SetupScreen } from './setup-screen.ts';

/**
 * The steps of the interactive setup that a person can also run by themselves: `modem init` runs all three,
 * and `integrations connect`, `skill install` and `mcp install` each run one when a person at a terminal
 * leaves out what to act on. Every question and progress line goes to stderr.
 */

/** Decodes a checklist's answer back into the host it names. */
const skillHostSchema = z.enum(['agents', 'claude', 'codex', 'cursor', 'gemini']);
const mcpHostSchema = z.enum(mcpHosts);

/** Offers the coding agents found on this machine for the skill, and installs it for each one picked. */
export async function installSkillStep(dependencies: CliCommandDependencies, screen: SetupScreen): Promise<void> {
    const hosts = await chooseAgents(dependencies.io, screen, await listSkillChoices(dependencies), {
        title: 'Install the skill for',
        action: 'install',
        alreadyDone: 'Already installed for',
    });
    for (const host of hosts) {
        await attempt(dependencies, screen, async () => {
            const result = await installBundledSkill('user', skillHostSchema.parse(host), 'copy', dependencies);
            const done = result.previous_status === 'outdated_copy' ? 'Updated' : 'Installed';
            screen.sayDone(`${nameCodingAgent(result.host)}: ${result.installed ? done : 'Already installed'} in ${result.path}`);
        });
    }
}

/** Offers the coding agents found on this machine for the MCP server, and registers it with each one picked. */
export async function registerMcpStep(dependencies: CliCommandDependencies, screen: SetupScreen): Promise<void> {
    const { io } = dependencies;
    const { mcpUrl } = resolveModemOrigins(io);
    const hosts = await chooseAgents(io, screen, await listMcpChoices(io, mcpUrl), {
        title: 'Register the MCP server with',
        action: 'register',
        alreadyDone: 'Already registered with',
    });
    for (const host of hosts) {
        await attempt(dependencies, screen, () => registerMcpServer(dependencies, screen, mcpHostSchema.parse(host), mcpUrl));
    }
}

/**
 * Says what is connected in a few lines, however many integrations there are, then offers the ones that can be
 * connected from here and connects each one picked, in turn.
 */
export async function connectIntegrationsStep(dependencies: CliCommandDependencies, screen: SetupScreen): Promise<void> {
    const { io } = dependencies;
    const pin = createArgvPinner(io);
    const session = await resolveCliSession(dependencies);
    const byName = new Intl.Collator('en', { sensitivity: 'base' });
    const rows = (await screen.during('Reading your integrations', () => listIntegrations(session))).sort((left, right) =>
        byName.compare(left.displayName, right.displayName),
    );
    if (rows.length === 0) {
        screen.say(plain('No integrations are available.'));
        return;
    }
    const names = (list: readonly IntegrationRow[]): string[] => list.map((row) => renderTerminalSafeText(row.displayName));
    const connected = rows.filter((row) => row.state === 'connected');
    const troubled = connected.filter((row) => row.healthIssues.length > 0);
    const locked = rows.filter((row) => row.state === 'locked');
    const open = rows.filter((row) => row.state !== 'connected' && row.state !== 'locked');
    const choices = open.filter((row) => row.connectUrl !== undefined);
    const elsewhere = open.filter((row) => row.connectUrl === undefined);

    if (connected.length === 0) screen.say(plain('Nothing is connected yet. Modem reads what your customers say from these.'));
    else screen.sayList(`Connected (${connected.length}):`, names(connected));
    if (troubled.length > 0) {
        const count = troubled.length === 1 ? 'One reports' : `${troubled.length} report`;
        screen.say(dim(`${count} a problem. See which: ${renderArgv(pin(['modem', 'integrations', 'list']))}`));
    }
    if (elsewhere.length > 0) screen.say(dim(`Set up in the dashboard: ${names(elsewhere).join(', ')}`));
    if (locked.length > 0) screen.say(dim(`On a higher plan: ${names(locked).join(', ')}`));
    if (choices.length === 0) return;

    screen.say();
    const picked = await askChecklist(io, {
        title: 'Connect',
        action: 'connect',
        items: choices.map((row) => ({ value: row.slug, label: renderTerminalSafeText(row.displayName) })),
    });
    for (const slug of picked) {
        await attempt(dependencies, screen, async () => {
            const outcome = await connectIntegration(dependencies, session, {
                slug,
                open: true,
                wait: true,
                timeoutSeconds: DEFAULT_CONNECT_TIMEOUT_SECONDS,
                intervalSeconds: DEFAULT_CONNECT_POLL_INTERVAL_SECONDS,
            });
            const name = renderTerminalSafeText(outcome.display_name);
            if (outcome.status === 'connected') screen.sayDone(`${name} is connected.`);
            else screen.say(plain(`${name} is not connected yet. Check later with: ${renderArgv(pin(outcome.resume_argv ?? []))}`));
        });
    }
}

/** The words one of the two coding-agent steps asks with. */
interface AgentQuestion {
    readonly title: string;
    readonly action: string;
    /** Completed by the names of the agents that need nothing: "Already installed for". */
    readonly alreadyDone: string;
}

/**
 * Asks which coding agents to set up, and says which already are.
 *
 * Nothing is asked when every agent found on this machine is already set up: the step is done, and an agent
 * that was not found is one command away.
 */
async function chooseAgents(
    io: CliIo,
    screen: SetupScreen,
    items: readonly ChecklistItem[],
    question: AgentQuestion,
): Promise<readonly string[]> {
    const done = items.filter((item) => item.done === true);
    if (done.length > 0 && !items.some((item) => item.suggested === true)) {
        screen.sayDone(`${question.alreadyDone} ${done.map((item) => item.label).join(', ')}.`);
        return [];
    }
    screen.say();
    return askChecklist(io, { title: question.title, action: question.action, items });
}

/** Registers the MCP server with one coding agent and says what happened, or what is left for the person to run. */
async function registerMcpServer(dependencies: CliCommandDependencies, screen: SetupScreen, host: McpHost, mcpUrl: URL): Promise<void> {
    const name = nameCodingAgent(host);
    const report = await screen.during(`Registering with ${name}`, () => installMcpHost(dependencies.io, host, 'user', mcpUrl));
    if (report.state === 'manual') {
        screen.say(plain(`${name}: Run this to finish: ${renderArgv(report.manual_argv ?? [])}`));
        return;
    }
    if (report.state === 'unconfirmed') {
        screen.say(plain(`${name}: Not confirmed. Check with: ${renderArgv(report.manual_argv ?? [])}`));
        return;
    }
    if (report.changed) recordOnboardingEvent(dependencies, 'mcp_installed', { host: report.host, user_scope: true });
    // Claude Code user scope is changed by Claude's own CLI; every other target is a file this CLI wrote.
    const where =
        report.ran_argv !== undefined
            ? ` by running ${report.ran_argv.map((argv) => `\`${renderArgv(argv)}\``).join(' and ')}`
            : ` in ${report.path ?? ''}`;
    screen.sayDone(`${name}: ${report.changed ? 'Registered' : 'Already registered'}${where}`);
}

/**
 * Runs one optional step; a failure is shown with its recovery command and the setup carries on. Being stopped
 * is not such a failure: it ends the setup.
 */
export async function attempt(dependencies: CliCommandDependencies, screen: SetupScreen, step: () => Promise<void>): Promise<void> {
    try {
        await step();
    } catch (cause) {
        dependencies.signal?.throwIfAborted();
        if (!(cause instanceof CliExit)) throw cause;
        const profile = getActiveProfile(dependencies.io);
        const next = cause.nextStep === undefined ? '' : ` Next: ${renderArgv(pinProfileArgv(cause.nextStep.argv, profile))}`;
        screen.say(plain(`Skipped: ${renderTerminalSafeText(pinProfileInProse(cause.message, profile))} (${cause.code}).${next}`));
    }
}
