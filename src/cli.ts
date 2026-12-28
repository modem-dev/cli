import { CommanderError } from 'commander';
import { primeAgentCommandCatalog } from './agent/remote-catalog.ts';
import { setActiveProfile } from './auth/profile-context.ts';
import { extractProfileFlag, resolveActiveProfile } from './auth/profile-store.ts';
import { createCanonicalHelpArgv, createUnknownCommandError, resolveCliCommandRoute } from './command-routing.ts';
import type { CliCommandDependencies } from './core/cli-dependencies.ts';
import { CliExit } from './core/cli-errors.ts';
import { resetCliWarnings } from './core/cli-warnings.ts';
import { detectCliOutputFormatArgv } from './output/cli-output.ts';
import { writeCliFailureWithFallback } from './output/command-output.ts';
import { CATALOG_INDEPENDENT_COMMANDS, createModemCliCommand } from './program.ts';
import { flushOnboardingTelemetry } from './telemetry/onboarding-telemetry.ts';

/** What one CLI invocation needs from the process: IO, HTTP and (optionally) time. */
export type ModemCliDependencies = Pick<CliCommandDependencies, 'io' | 'fetchImplementation' | 'clock'>;

/**
 * Runs one `modem` invocation and returns its exit code.
 *
 * `rawArgumentVector` is the arguments after the program name. Every failure is emitted through the output
 * contract (a structured error on stdout for machine formats, text on stderr for a terminal) and mapped
 * to a documented exit code; nothing is thrown to the caller and `process` is never touched, so the whole
 * CLI can be driven in-process by tests.
 */
export async function runModemCli(rawArgumentVector: readonly string[], dependencies: ModemCliDependencies): Promise<number> {
    const { io } = dependencies;
    const requestedFormat = detectCliOutputFormatArgv(rawArgumentVector);
    resetCliWarnings(io);
    try {
        return await runCommandLine(rawArgumentVector, dependencies);
    } catch (error) {
        const failure = error instanceof CliExit ? error : new CliExit('Unexpected CLI failure', 1, { code: 'CLI_UNEXPECTED_FAILURE' });
        return writeCliFailureWithFallback(io, failure, requestedFormat).exitCode;
    } finally {
        // Setup events are sent while the command works; this only waits, briefly, for the ones still in flight.
        await flushOnboardingTelemetry(io);
    }
}

/** Resolves the profile, builds the command tree and runs it; a failure is thrown as the `CliExit` to report. */
async function runCommandLine(rawArgumentVector: readonly string[], dependencies: ModemCliDependencies): Promise<number> {
    const { io } = dependencies;
    const requestedFormat = detectCliOutputFormatArgv(rawArgumentVector);
    const { argv: argumentVector, profile: profileFlag } = extractProfileFlag(rawArgumentVector);
    const firstCommand = argumentVector.find((argument) => !argument.startsWith('-'));
    // The profile decides which files and endpoints every command sees, so it is bound before anything else.
    setActiveProfile(io, await resolveActiveProfile(io, profileFlag, firstCommand === 'profile'));
    let usageHelpArgv = ['modem', '--help'];
    try {
        // Generated commands register from the active catalog, so the spec resolves first, but only
        // for invocations that could reach one: setup, sign-in and MCP must work without it.
        const catalogIndependent = firstCommand !== undefined && CATALOG_INDEPENDENT_COMMANDS.has(firstCommand);
        if (!catalogIndependent) {
            await primeAgentCommandCatalog({ io, fetchImplementation: dependencies.fetchImplementation });
        }
        const program = createModemCliCommand({ ...dependencies, usageErrorFormat: requestedFormat });
        const canonicalHelpArgv = createCanonicalHelpArgv(program, [...argumentVector]);
        if (canonicalHelpArgv !== undefined) {
            throw new CliExit('Positional help is not supported; append --help to the command path', 3, {
                code: 'CLI_USAGE_ERROR',
                nextStep: { action: 'show_help', argv: canonicalHelpArgv },
            });
        }
        const commandRoute = resolveCliCommandRoute(program, [...argumentVector]);
        usageHelpArgv = ['modem', ...commandRoute.commandPath, '--help'];
        if (commandRoute.unknownCommand !== undefined) throw createUnknownCommandError(commandRoute, catalogIndependent);
        await program.parseAsync([...argumentVector], { from: 'user' });
        return 0;
    } catch (error) {
        if (!(error instanceof CommanderError)) throw error;
        // Commander reports --help and --version as an "error" with exit code 0.
        if (error.exitCode === 0) return 0;
        throw normalizeCommanderError(error, usageHelpArgv);
    }
}

/** Maps Commander parser categories into stable CLI protocol errors with command-scoped recovery. */
function normalizeCommanderError(error: CommanderError, helpArgv: readonly string[]): CliExit {
    return new CliExit(error.message.replace(/^error:\s*/u, ''), 3, {
        code: getCommanderCliErrorCode(error.code),
        nextStep: { action: 'show_help', argv: helpArgv },
    });
}

/** Returns the stable public code for one Commander parser category. */
function getCommanderCliErrorCode(code: string): string {
    switch (code) {
        case 'commander.unknownCommand':
            return 'CLI_COMMAND_UNKNOWN';
        case 'commander.unknownOption':
            return 'CLI_OPTION_UNKNOWN';
        case 'commander.excessArguments':
            return 'CLI_ARGUMENTS_EXCESS';
        case 'commander.missingArgument':
            return 'CLI_ARGUMENT_REQUIRED';
        case 'commander.optionMissingArgument':
            return 'CLI_OPTION_VALUE_REQUIRED';
        case 'commander.missingMandatoryOptionValue':
            return 'CLI_OPTION_REQUIRED';
        case 'commander.invalidArgument':
            return 'CLI_ARGUMENT_INVALID';
        default:
            return 'CLI_USAGE_ERROR';
    }
}
