import type { Command } from 'commander';
import { MODEM_API_KEY_ENVIRONMENT_VARIABLE } from '../auth/cli-session.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { addCommandOutputOptions } from '../output/output-options.ts';
import { addSignInOptions, executeSignIn, type SignInCommandOptions } from './auth-command.ts';

/**
 * Registers `modem org switch`. A sign-in belongs to the one organization the person picked on the claim page,
 * so switching is signing in again and choosing another there.
 */
export function registerOrgCommands(program: Command, dependencies: CliCommandDependencies): void {
    const orgCommand = program.command('org').description('Change the Modem organization commands act in');
    orgCommand.action(() => orgCommand.outputHelp());

    addCommandOutputOptions(
        addSignInOptions(
            orgCommand
                .command('switch')
                .description('Sign in again and pick another organization on the sign-in page; every later command acts in it'),
            'finish it with `modem auth login --resume --code <code>`',
        ).addHelpText(
            'after',
            `
The organizations you belong to are listed on the sign-in page, where you pick one, approve,
and read back the code. The new sign-in replaces the stored one only once the code is accepted,
and the one it replaces is then revoked.
`,
        ),
    ).action(async (options: SignInCommandOptions) => {
        if (dependencies.io.env[MODEM_API_KEY_ENVIRONMENT_VARIABLE]?.trim()) {
            throw new CliExit(
                `An org API key is bound to one organization; unset ${MODEM_API_KEY_ENVIRONMENT_VARIABLE} to switch organizations`,
                3,
                { code: 'CLI_ORGANIZATION_FIXED', safeDetails: { source: 'environment' } },
            );
        }
        await executeSignIn(
            {
                resume: false,
                wait: options.wait,
                open: options.open,
                force: true,
                email: options.email,
            },
            'org.switch',
            options,
            dependencies,
        );
    });
}
