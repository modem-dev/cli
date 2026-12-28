import { CommanderError } from 'commander';
import { readAgentCatalogOverride } from './agent/agent-catalog-spec.ts';
import { setActiveProfile } from './auth/profile-context.ts';
import { extractProfileFlag, resolveActiveProfile } from './auth/profile-store.ts';
import { createCanonicalHelpArgv, createUnknownCommandError, resolveCliCommandRoute } from './command-routing.ts';
import type { CliCommandDependencies } from './core/cli-dependencies.ts';
import { CliExit, routeJsonlStreamFailure } from './core/cli-errors.ts';
import type { CliIo } from './core/cli-io.ts';
import { CliInterrupted, isOutputClosed, makeInterruptible } from './core/interruption.ts';
import { detectCliOutputFormatArgv, type CliOutputFormat } from './output/cli-output.ts';
import { writeCliFailureWithFallback } from './output/command-output.ts';
import { createModemCliCommand } from './program.ts';
import { createTerminalSafeIo } from './safety/terminal-safe-text.ts';
import { flushOnboardingTelemetry } from './telemetry/onboarding-telemetry.ts';

/** What one CLI invocation needs from the process: IO, HTTP and (optionally) time and the signal that stops it. */
export type ModemCliDependencies = Pick<CliCommandDependencies, 'io' | 'fetchImplementation' | 'clock' | 'signal'>;

/**
 * Runs one `modem` invocation and returns its exit code.
 *
 * `rawArgumentVector` is the arguments after the program name. Every failure is emitted through the output
 * contract (a structured error on stdout for machine formats, text on stderr for a terminal) and mapped
 * to a documented exit code; nothing is thrown to the caller and `process` is never touched, so the whole
 * CLI can be driven in-process by tests.
 *
 * Aborting `signal` ends whatever the command is waiting for with the signal's reason, which is then reported
 * like any failure. A command stopped by an interrupt exits 128 plus the signal number, unless it left something
 * running that can be resumed; one whose reader closed stdout is not a failure and exits 0.
 */
export async function runModemCli(rawArgumentVector: readonly string[], processDependencies: ModemCliDependencies): Promise<number> {
    const finished = new AbortController();
    const stop = processDependencies.signal;
    const dependencies = makeInterruptible(
        // Everything the command writes passes through this, so no text reaches a terminal unescaped.
        { ...processDependencies, io: createTerminalSafeIo(processDependencies.io) },
        stop === undefined ? finished.signal : AbortSignal.any([stop, finished.signal]),
    );
    const { io } = dependencies;
    const requestedFormat = detectCliOutputFormatArgv(rawArgumentVector);
    try {
        const exitCode = await runCommandLine(rawArgumentVector, dependencies);
        await io.flushOutput();
        return exitCode;
    } catch (error) {
        const failure = error instanceof CliExit ? error : new CliExit('Unexpected CLI failure', 1, { code: 'CLI_UNEXPECTED_FAILURE' });
        if (isOutputClosed(failure)) return 0;
        // With JSONL, stdout holds records only: a line reader would take a failure envelope for one.
        const routedFailure = requestedFormat === 'jsonl' ? routeJsonlStreamFailure(failure) : failure;
        const { exitCode } = await reportFailure(io, routedFailure, requestedFormat);
        return stop?.reason instanceof CliInterrupted && exitCode === 1 ? stop.reason.signalExitCode : exitCode;
    } finally {
        // Setup events are sent while the command works; this only waits, briefly, for the ones still in flight.
        await flushOnboardingTelemetry(io);
        // A request the command stopped waiting for would otherwise keep the process alive until it times out.
        finished.abort();
    }
}

/** Writes the failure, and writes it again elsewhere when the stream reports only afterwards that it was lost. */
async function reportFailure(io: CliIo, failure: CliExit, format: CliOutputFormat | undefined): Promise<CliExit> {
    const reported = writeCliFailureWithFallback(io, failure, format);
    try {
        await io.flushOutput();
        return reported;
    } catch {
        return writeCliFailureWithFallback(io, reported, format);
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
        const catalogSpec = await readAgentCatalogOverride(io);
        const program = createModemCliCommand({ ...dependencies, usageErrorFormat: requestedFormat, catalogSpec });
        const canonicalHelpArgv = createCanonicalHelpArgv(program, [...argumentVector]);
        if (canonicalHelpArgv !== undefined) {
            throw new CliExit('Positional help is not supported; append --help to the command path', 3, {
                code: 'CLI_USAGE_ERROR',
                nextStep: { action: 'show_help', argv: canonicalHelpArgv },
            });
        }
        const commandRoute = resolveCliCommandRoute(program, [...argumentVector]);
        usageHelpArgv = ['modem', ...commandRoute.commandPath, '--help'];
        if (commandRoute.unknownCommand !== undefined) throw createUnknownCommandError(commandRoute);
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
    let message = error.message.replace(/^error:\s*/u, '');
    // Commander lists the arguments it did not expect. They can hold secrets, so only their number is reported.
    if (error.code === 'commander.excessArguments') message = message.replace(/ but got (\d+): .*$/su, ' but got $1.');
    return new CliExit(message, 3, {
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
