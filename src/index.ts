import { CommanderError, type Command } from 'commander';
import { primeAgentCommandCatalog } from './agent/remote-catalog.ts';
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

interface CliCommandRoute {
    readonly commandPath: readonly string[];
    readonly unknownCommand?: string;
    readonly candidates?: readonly string[];
}

/** Resolves leading command names without interpreting leaf positional arguments or options. */
function resolveCliCommandRoute(program: Command, arguments_: readonly string[]): CliCommandRoute {
    const commandPath: string[] = [];
    let command = program;
    for (const argument of arguments_) {
        if (argument.startsWith('-') || command.commands.length === 0) break;
        const childCommand = command.commands.find((candidate) => candidate.name() === argument || candidate.aliases().includes(argument));
        if (childCommand === undefined) {
            return {
                commandPath,
                unknownCommand: argument,
                candidates: command.commands.map((candidate) => candidate.name()),
            };
        }
        commandPath.push(childCommand.name());
        command = childCommand;
    }
    return { commandPath };
}

/** Creates a routing error that teaches the noun-first command convention and points to local help. */
function createUnknownCommandError(route: CliCommandRoute): CliExit {
    const helpCommand = ['modem', ...route.commandPath, '--help'];
    const scope = route.commandPath.join(' ');
    const message =
        route.commandPath.length === 0
            ? `Unknown command: ${route.unknownCommand}. Commands use "modem <resource> <action>"; run "${helpCommand.join(' ')}"`
            : `Unknown ${scope} action: ${route.unknownCommand}. Run "${helpCommand.join(' ')}" to list valid actions`;
    return new CliExit(message, 3, {
        code: route.commandPath.length === 0 ? 'CLI_COMMAND_UNKNOWN' : 'CLI_COMMAND_ACTION_UNKNOWN',
        safeDetails: { command_path: route.commandPath, candidates: route.candidates },
        nextStep: { action: 'show_help', argv: helpCommand },
    });
}

/** Rewrites legacy root or group positional help into the one canonical suffix --help argv. */
function createCanonicalHelpArgv(program: Command, arguments_: readonly string[]): string[] | undefined {
    if (arguments_[0] === 'help') return ['modem', ...arguments_.slice(1), '--help'];
    const rootCommand = program.commands.find((command) => command.name() === arguments_[0]);
    if (rootCommand !== undefined && rootCommand.commands.length > 0 && arguments_[1] === 'help') {
        return ['modem', rootCommand.name(), ...arguments_.slice(2), '--help'];
    }
    return undefined;
}
