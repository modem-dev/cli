import { CommanderError } from 'commander';
import { primeAgentCommandCatalog } from './agent/remote-catalog.ts';
import { createCanonicalHelpArgv, createUnknownCommandError, resolveCliCommandRoute } from './command-routing.ts';
import { createModemCliCommand } from './commands/api-command.ts';
import { CliExit } from './core/cli-errors.ts';
import { createProcessCliIo, detectCliOutputFormatArgv } from './output/cli-output.ts';
import { writeBoundedCliFailure } from './output/command-output.ts';

let commandFailed = false;
// A consumer that closes the pipe early (`| head`) is not an error — but it must not mask one either.
const io = createProcessCliIo(() => {
    if (!commandFailed) process.exitCode = 0;
});
const requestedFormat = detectCliOutputFormatArgv(process.argv);
let usageHelpArgv = ['modem', '--help'];

try {
    const arguments_ = process.argv.slice(2);
    // Generated commands register from the active catalog, so the remote spec resolves first.
    await primeAgentCommandCatalog({ io, fetchImplementation: fetch });
    const program = createModemCliCommand({ io, fetchImplementation: fetch, usageErrorFormat: requestedFormat });
    const canonicalHelpArgv = createCanonicalHelpArgv(program, arguments_);
    if (canonicalHelpArgv !== undefined) {
        throw new CliExit('Positional help is not supported; append --help to the command path', 3, {
            code: 'CLI_USAGE_ERROR',
            nextStep: { action: 'show_help', argv: canonicalHelpArgv },
        });
    }
    const commandRoute = resolveCliCommandRoute(program, arguments_);
    usageHelpArgv = ['modem', ...commandRoute.commandPath, '--help'];
    if (commandRoute.unknownCommand !== undefined) throw createUnknownCommandError(commandRoute);
    await program.parseAsync(process.argv);
} catch (error) {
    commandFailed = true;
    if (error instanceof CommanderError) {
        process.exitCode = error.exitCode === 0 ? 0 : 3;
        if (error.exitCode !== 0) {
            const emittedFailure = await writeBoundedCliFailure(io, normalizeCommanderError(error, usageHelpArgv), requestedFormat);
            process.exitCode = emittedFailure.exitCode;
        }
    } else if (error instanceof CliExit) {
        const emittedFailure = await writeBoundedCliFailure(io, error, requestedFormat);
        process.exitCode = emittedFailure.exitCode;
    } else {
        const emittedFailure = await writeBoundedCliFailure(
            io,
            new CliExit('Unexpected CLI failure', 1, { code: 'CLI_UNEXPECTED_FAILURE' }),
            requestedFormat,
        );
        process.exitCode = emittedFailure.exitCode;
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
