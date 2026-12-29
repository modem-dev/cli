import type { Command } from 'commander';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { collectSetupStatus, createSetupStatusRenderer } from '../onboarding/setup-status.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';

/** Registers `modem status`: the one command that says whether setup is finished and what is left. */
export function registerStatusCommand(program: Command, dependencies: CliCommandDependencies): void {
    addCommandOutputOptions(
        program
            .command('status')
            .description('Show where setup stands: sign-in, organization, integrations, MCP server, skill, and what to do next')
            .addHelpText(
                'after',
                `
Exits 0 whether or not setup is finished: the answer is in the result (\`ready\`, \`next_steps\`).
It exits non-zero only when the status itself could not be produced.
`,
            ),
    ).action(async (options: CommandOutputOptions) => {
        const status = await collectSetupStatus(dependencies);
        // Sent only for a setup this machine saw start, and once: see `recordOnboardingEvent`.
        if (status.ready) recordOnboardingEvent(dependencies, 'setup_completed', { connected_count: status.integrations.connected.length });
        await writeCommandResult(
            dependencies.io,
            { operationId: 'status', payload: status, renderText: createSetupStatusRenderer(dependencies.io) },
            options,
        );
    });
}
