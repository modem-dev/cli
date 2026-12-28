import type { Command } from 'commander';
import { isAgentCatalogAvailable } from './agent/openapi-command-catalog.ts';
import { CliExit } from './core/cli-errors.ts';

/** One resolved command path, plus the first name that did not match when routing stopped short. */
export interface CliCommandRoute {
    readonly commandPath: readonly string[];
    readonly unknownCommand?: string;
    readonly candidates?: readonly string[];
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
            };
        }
        commandPath.push(childCommand.name());
        command = childCommand;
    }
    return { commandPath };
}

/** Creates a routing error that teaches the noun-first command convention and points to local help. */
export function createUnknownCommandError(route: CliCommandRoute, catalogIndependent = false): CliExit {
    // Without a catalog the command tree is missing every generated resource and action, so a name that
    // did not register is indistinguishable from one the catalog would have provided. That holds at any
    // depth: `topics url` registers without a catalog, which leaves a real `topics` group whose actions
    // are nearly all absent, and calling those "unknown actions" would send an agent to fix a command it
    // spelled correctly. The honest failure is the catalog one either way. A hand-written group (`auth`,
    // `mcp`, ...) owes nothing to the catalog, so a misspelled action there is simply unknown.
    if (!catalogIndependent && !isAgentCatalogAvailable()) {
        return new CliExit(
            'Generated commands are unavailable: the OpenAPI command catalog could not be fetched and no usable cached copy exists',
            1,
            {
                code: 'CLI_CATALOG_UNAVAILABLE',
                retryable: true,
                safeDetails: { attempted_command: route.unknownCommand },
            },
        );
    }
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
export function createCanonicalHelpArgv(program: Command, arguments_: readonly string[]): string[] | undefined {
    if (arguments_[0] === 'help') return ['modem', ...arguments_.slice(1), '--help'];
    const rootCommand = program.commands.find((command) => command.name() === arguments_[0]);
    if (rootCommand !== undefined && rootCommand.commands.length > 0 && arguments_[1] === 'help') {
        return ['modem', rootCommand.name(), ...arguments_.slice(2), '--help'];
    }
    return undefined;
}
