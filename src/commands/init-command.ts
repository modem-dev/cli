import type { Command } from 'commander';
import { createArgvPinner, pinProfileInProse } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import { ORGANIZATION_SWITCH_ARGV, signInWithAgentRegistration } from '../auth/sign-in.ts';
import { isPersonAtTerminal } from '../core/agent-environment.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { AGENT_SETUP_GUIDE } from '../onboarding/agent-guide.ts';
import { createSetupScreen } from '../onboarding/setup-screen.ts';
import { collectSetupStatus, createSetupStatusRenderer } from '../onboarding/setup-status.ts';
import { attempt, connectIntegrationsStep, installSkillStep, registerMcpStep } from '../onboarding/setup-steps.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { dim } from '../output/styled-text.ts';
import { renderArgv } from '../output/text-render.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';
import { createLoginPending } from './auth-command.ts';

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
    return isPersonAtTerminal(io);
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
    await attempt(dependencies, screen, () => connectIntegrationsStep(dependencies, screen));

    screen.step(3, 'Modem skill for your coding agents');
    screen.say(dim('Teaches your agent the modem commands. Copied into its own skills folder.'));
    await attempt(dependencies, screen, () => installSkillStep(dependencies, screen));

    screen.step(4, 'Modem MCP server for your coding agents');
    screen.say(dim('Only the URL is written. Your agent signs in to Modem itself on first use.'));
    await attempt(dependencies, screen, () => registerMcpStep(dependencies, screen));

    screen.say();
    const status = await screen.during('Checking your setup', () => collectSetupStatus(dependencies));
    if (status.ready) recordOnboardingEvent(dependencies, 'setup_completed', { connected_count: status.integrations.connected.length });
    await writeCommandResult(io, { operationId: 'init', payload: status, renderText: createSetupStatusRenderer(io) }, options);
}
