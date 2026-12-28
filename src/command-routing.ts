import type { Command } from 'commander';
import { CliExit } from './core/cli-errors.ts';

/** One resolved command path, plus the first name that did not match when routing stopped short. */
export interface CliCommandRoute {
    readonly commandPath: readonly string[];
    readonly unknownCommand?: string;
    readonly candidates?: readonly string[];
    /** Why the commands that could have matched are missing, when they could not be built. */
    readonly unavailable?: CliExit;
}

const missingSubcommandFailures = new WeakMap<Command, CliExit>();

/** Records why some sub-commands of `parent` could not be built, so naming one reports that and not a typo. */
export function setMissingSubcommandFailure(parent: Command, failure: CliExit): void {
    missingSubcommandFailures.set(parent, failure);
}

/** Resolves leading command names without interpreting leaf positional arguments or options. */
export function resolveCliCommandRoute(program: Command, arguments_: readonly string[]): CliCommandRoute {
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
                unavailable: missingSubcommandFailures.get(command),
            };
        }
        commandPath.push(childCommand.name());
        command = childCommand;
    }
    return { commandPath };
}

/** Creates a routing error that teaches the noun-first command convention and points to local help. */
export function createUnknownCommandError(route: CliCommandRoute): CliExit {
    if (route.unavailable !== undefined) return route.unavailable;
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

/** Rewrites positional help (`modem help topics`, `modem topics help`) into the one canonical suffix --help argv. */
export function createCanonicalHelpArgv(program: Command, arguments_: readonly string[]): string[] | undefined {
    if (arguments_[0] === 'help') return ['modem', ...arguments_.slice(1), '--help'];
    const rootCommand = program.commands.find((command) => command.name() === arguments_[0]);
    if (rootCommand !== undefined && rootCommand.commands.length > 0 && arguments_[1] === 'help') {
        return ['modem', rootCommand.name(), ...arguments_.slice(2), '--help'];
    }
    return undefined;
}
