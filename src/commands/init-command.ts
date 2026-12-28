import type { Command } from 'commander';
import { z } from 'zod';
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
import { integrationSlugSchema, listIntegrations } from '../integrations/integration-list.ts';
import { installMcpHost, mcpHosts } from '../mcp/host-config.ts';
import { AGENT_SETUP_GUIDE } from '../onboarding/agent-guide.ts';
import { collectSetupStatus, renderSetupStatusText } from '../onboarding/setup-status.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { renderArgv } from '../output/text-render.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';
import { createLoginPending } from './auth-command.ts';
import { renderIntegrationTable } from './integrations-command.ts';
import { installBundledSkill } from './skill-command.ts';

const skillHostAnswerSchema = z.enum(['agents', 'claude', 'codex', 'cursor', 'gemini']);
const mcpHostAnswerSchema = z.enum(mcpHosts);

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
integrations, and the optional skill and MCP registration, then prints the same summary as \`modem status\`.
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
 */
async function runSetupWizard(options: InitOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    const say = (text: string): void => io.writeStderr(`${text}\n`);
    const pin = createArgvPinner(io);

    say('Setting up Modem.\n\nStep 1 of 4: sign in');
    if (io.env.MODEM_API_KEY?.trim()) {
        say('Using the organization API key in MODEM_API_KEY; no sign-in needed.');
    } else {
        const signIn = await signInWithAgentRegistration(dependencies, {
            resume: false,
            wait: true,
            open: true,
            force: false,
            prompt: true,
        });
        if (signIn.status !== 'signed_in') throw createLoginPending(signIn);
        say(
            `${signIn.already_signed_in ? 'Already signed in' : 'Signed in'} as ${renderTerminalSafeText(signIn.person.email)}, working in ` +
                `${renderTerminalSafeText(`${signIn.organization.name} (${signIn.organization.slug})`)}. To work in another, run: ${renderArgv(pin(ORGANIZATION_SWITCH_ARGV))}`,
        );
    }

    say('\nStep 2 of 4: integrations');
    await connectIntegrations(dependencies, say, pin);

    say('\nStep 3 of 4: Modem skill for your coding agent (optional)');
    const skillAnswer = await ask(io, 'Install the skill for which agent? [agents/claude/codex/cursor/gemini, Enter to skip] ');
    const skillHost = skillHostAnswerSchema.safeParse(skillAnswer);
    if (skillHost.success) {
        await attempt(io, say, async () => {
            const result = await installBundledSkill('user', skillHost.data, 'copy', dependencies);
            const done = result.previous_status === 'outdated_copy' ? 'Updated' : 'Installed';
            say(`${result.installed ? done : 'Already installed'}: ${result.path}`);
        });
    } else if (skillAnswer !== '') say('Not a known agent; skipped.');

    say('\nStep 4 of 4: Modem MCP server for your coding agent (optional)');
    const mcpAnswer = await ask(io, `Register the MCP server with which agent? [${mcpHosts.join('/')}, Enter to skip] `);
    const mcpHost = mcpHostAnswerSchema.safeParse(mcpAnswer);
    if (mcpHost.success) {
        await attempt(io, say, async () => {
            const session = await resolveCliSession(dependencies);
            const report = await installMcpHost(io, mcpHost.data, 'user', session.mcpUrl);
            if (report.state === 'manual') {
                say(`Run this to finish: ${renderArgv(report.manual_argv ?? [])}`);
                return;
            }
            if (report.state === 'unconfirmed') {
                say(`Not confirmed. Check with: ${renderArgv(report.manual_argv ?? [])}`);
                return;
            }
            if (report.changed) recordOnboardingEvent(dependencies, 'mcp_installed', { host: report.host, user_scope: true });
            // Claude Code user scope is changed by Claude's own CLI; every other target is a file this CLI wrote.
            const where =
                report.ran_argv !== undefined
                    ? ` by running ${report.ran_argv.map((argv) => `\`${renderArgv(argv)}\``).join(' and ')}`
                    : ` in ${report.path ?? ''}`;
            say(`${report.changed ? 'Registered' : 'Already registered'}${where} (URL only; no credential written).`);
        });
    } else if (mcpAnswer !== '') say('Not a known agent; skipped.');

    say('');
    const status = await collectSetupStatus(dependencies);
    if (status.ready) recordOnboardingEvent(dependencies, 'setup_completed', { connected_count: status.integrations.connected.length });
    await writeCommandResult(io, { operationId: 'init', payload: status, renderText: renderSetupStatusText }, options);
}

/** Shows what is connected and connects whatever the person names, one at a time, until they stop. */
async function connectIntegrations(dependencies: CliCommandDependencies, say: (text: string) => void, pin: ArgvPinner): Promise<void> {
    const { io } = dependencies;
    await attempt(io, say, async () => {
        const session = await resolveCliSession(dependencies);
        while (true) {
            const rows = await listIntegrations(session);
            say(rows.length === 0 ? 'No integrations are available.' : renderIntegrationTable(rows, pin));
            if (!rows.some((row) => row.state !== 'connected' && row.connectUrl !== undefined)) return;
            const answer = await ask(io, 'Connect which integration? [slug, Enter to continue] ');
            if (answer === '') return;
            const slug = integrationSlugSchema.safeParse(answer);
            if (!slug.success || !rows.some((row) => row.slug === slug.data)) {
                say('That is not one of the integrations listed.');
                continue;
            }
            const outcome = await connectIntegration(dependencies, session, {
                slug: slug.data,
                open: true,
                wait: true,
                timeoutSeconds: DEFAULT_CONNECT_TIMEOUT_SECONDS,
                intervalSeconds: DEFAULT_CONNECT_POLL_INTERVAL_SECONDS,
            });
            const name = renderTerminalSafeText(outcome.display_name);
            say(
                outcome.status === 'connected'
                    ? `${name} is connected.`
                    : `${name} is not connected yet. Check later with: ${renderArgv(pin(outcome.resume_argv ?? []))}`,
            );
        }
    });
}

/** Reads one trimmed answer; a closed stdin is the same as pressing Enter. */
async function ask(io: CliIo, question: string): Promise<string> {
    return ((await io.promptLine(question)) ?? '').trim();
}

/** Runs one optional step; a failure is shown with its recovery command and the setup carries on. */
async function attempt(io: CliIo, say: (text: string) => void, step: () => Promise<void>): Promise<void> {
    try {
        await step();
    } catch (cause) {
        if (!(cause instanceof CliExit)) throw cause;
        const profile = getActiveProfile(io);
        const next = cause.nextStep === undefined ? '' : ` Next: ${renderArgv(pinProfileArgv(cause.nextStep.argv, profile))}`;
        say(`Skipped: ${renderTerminalSafeText(pinProfileInProse(cause.message, profile))} (${cause.code}).${next}`);
    }
}
