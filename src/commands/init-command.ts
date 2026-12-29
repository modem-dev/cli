import type { Command } from 'commander';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { resolveCliSession } from '../auth/cli-session.ts';
import { createArgvPinner, pinProfileArgv, pinProfileInProse, type ArgvPinner } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import { ORGANIZATION_SWITCH_ARGV, signInWithAgentRegistration } from '../auth/sign-in.ts';
import { detectAgentHost } from '../core/agent-environment.ts';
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
import { AGENT_SETUP_GUIDE } from '../onboarding/agent-guide.ts';
import { listMcpChoices, listSkillChoices, nameCodingAgent } from '../onboarding/coding-agents.ts';
import { createSetupScreen, type SetupScreen } from '../onboarding/setup-screen.ts';
import { collectSetupStatus, createSetupStatusRenderer } from '../onboarding/setup-status.ts';
import { askChecklist, type ChecklistItem } from '../output/checklist-prompt.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { dim, plain } from '../output/styled-text.ts';
import { renderArgv } from '../output/text-render.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';
import { createLoginPending } from './auth-command.ts';
import { installBundledSkill } from './skill-command.ts';

/** Decodes a checklist's answer back into the host it names. */
const skillHostSchema = z.enum(['agents', 'claude', 'codex', 'cursor', 'gemini']);
const mcpHostSchema = z.enum(mcpHosts);

interface InitOptions extends CommandOutputOptions {
    readonly guide?: boolean;
    readonly interactive?: boolean;
}

/** Registers `modem init`: the agent setup guide, or the interactive setup for a person. */
export function registerInitCommand(program: Command, dependencies: CliCommandDependencies): void {
    addCommandOutputOptions(
        program
            .command('init')
            .description('Set up Modem: an interactive setup for a person, or the step-by-step guide for a coding agent')
            .option('--guide', 'print the agent setup guide (the default when not on a terminal); changes nothing')
            .option('--interactive', 'run the interactive setup even when not on a terminal (answers are read from stdin)')
            .addHelpText(
                'after',
                `
On a terminal, init walks a person through sign-in (choosing the organization in the browser),
integrations, and the skill and MCP registration for the coding agents found on this machine, then prints
the same summary as \`modem status\`. Each step opens with its suggestion ticked, so Enter accepts it.
Anywhere else, or with --guide, it prints a Markdown guide for a coding agent and exits without
signing in or changing any setup; --json wraps the guide as {"guide": "..."}.
`,
            ),
    ).action(async (options: InitOptions) => {
        if (options.guide === true && options.interactive === true) {
            throw new CliExit('--guide and --interactive cannot be combined', 3, { code: 'CLI_USAGE_ERROR' });
        }
        const interactive = shouldRunWizard(dependencies.io, options);
        recordOnboardingEvent(dependencies, 'init_started', { interactive });
        if (interactive) await runSetupWizard(options, dependencies);
        else await printAgentGuide(options, dependencies);
    });
}

function shouldRunWizard(io: CliIo, options: InitOptions): boolean {
    if (options.interactive === true) return true;
    if (options.guide === true) return false;
    // A coding agent gets the guide even on a terminal: it cannot answer prompts or approve a sign-in.
    return io.stdinIsTTY && io.stdoutIsTTY && detectAgentHost(io) === undefined;
}

/**
 * Prints the guide as Markdown unless a machine format was asked for by name.
 *
 * This is the one result that is not an envelope by default off a terminal: it is prose for the agent to
 * read, and JSON-escaping it would only make it harder to follow.
 */
async function printAgentGuide(options: InitOptions, dependencies: CliCommandDependencies): Promise<void> {
    // Every command the guide names runs in the profile this invocation was given.
    const guide = pinProfileInProse(AGENT_SETUP_GUIDE, getActiveProfile(dependencies.io));
    if (options.format === undefined || options.format === 'text') {
        if (options.jq !== undefined) throw new CliExit('--jq needs --json for the guide', 3, { code: 'CLI_USAGE_ERROR' });
        dependencies.io.writeStdout(guide);
        return;
    }
    await writeCommandResult(dependencies.io, { operationId: 'init.guide', payload: { guide } }, options);
}

/**
 * The interactive setup. Every question and progress line goes to stderr; stdout carries only the final
 * summary. Each step first checks whether it is already done, so running the wizard again is harmless, and
 * an optional step that fails is reported and skipped rather than ending the setup.
 *
 * After the sign-in every step is a checklist that opens with its suggestion ticked, so Enter alone carries
 * the setup through: nothing for the integrations, which each need a visit to a browser, and every coding
 * agent found on this machine for the skill and the MCP server.
 */
async function runSetupWizard(options: InitOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    const screen = createSetupScreen(io);
    const pin = createArgvPinner(io);

    screen.banner();
    screen.step(1, 'sign in');
    if (io.env.MODEM_API_KEY?.trim()) {
        screen.sayDone('Using the organization API key in MODEM_API_KEY; no sign-in needed.');
    } else {
        const signIn = await signInWithAgentRegistration(dependencies, {
            resume: false,
            wait: true,
            open: true,
            force: false,
            prompt: true,
        });
        if (signIn.status !== 'signed_in') throw createLoginPending(signIn);
        screen.sayDone(
            `${signIn.already_signed_in ? 'Already signed in' : 'Signed in'} as ${renderTerminalSafeText(signIn.person.email)}, working in ` +
                `${renderTerminalSafeText(`${signIn.organization.name} (${signIn.organization.slug})`)}. To work in another, run: ${renderArgv(pin(ORGANIZATION_SWITCH_ARGV))}`,
        );
    }

    screen.step(2, 'integrations');
    await attempt(dependencies, screen, () => connectIntegrations(dependencies, screen, pin));

    screen.step(3, 'Modem skill for your coding agents');
    screen.say(dim('Teaches your agent the modem commands. Copied into its own skills folder.'));
    await attempt(dependencies, screen, async () => {
        const hosts = await chooseAgents(io, screen, await listSkillChoices(dependencies), {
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
    });

    screen.step(4, 'Modem MCP server for your coding agents');
    screen.say(dim('Only the URL is written. Your agent signs in to Modem itself on first use.'));
    await attempt(dependencies, screen, async () => {
        const { mcpUrl } = resolveModemOrigins(io);
        const hosts = await chooseAgents(io, screen, await listMcpChoices(io, mcpUrl), {
            title: 'Register the MCP server with',
            action: 'register',
            alreadyDone: 'Already registered with',
        });
        for (const host of hosts) {
            await attempt(dependencies, screen, () => registerMcpServer(dependencies, screen, mcpHostSchema.parse(host), mcpUrl));
        }
    });

    screen.say();
    const status = await collectSetupStatus(dependencies);
    if (status.ready) recordOnboardingEvent(dependencies, 'setup_completed', { connected_count: status.integrations.connected.length });
    await writeCommandResult(io, { operationId: 'init', payload: status, renderText: createSetupStatusRenderer(io) }, options);
}

/**
 * Says what is connected in a few lines, however many integrations there are, then offers the ones that can be
 * connected from here and connects each one picked, in turn.
 */
async function connectIntegrations(dependencies: CliCommandDependencies, screen: SetupScreen, pin: ArgvPinner): Promise<void> {
    const { io } = dependencies;
    const session = await resolveCliSession(dependencies);
    const byName = new Intl.Collator('en', { sensitivity: 'base' });
    const rows = (await listIntegrations(session)).sort((left, right) => byName.compare(left.displayName, right.displayName));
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
    const report = await installMcpHost(dependencies.io, host, 'user', mcpUrl);
    const name = nameCodingAgent(host);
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
async function attempt(dependencies: CliCommandDependencies, screen: SetupScreen, step: () => Promise<void>): Promise<void> {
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
