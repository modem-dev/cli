import type { Command } from 'commander';
import { createCanonicalHelpArgv, createUnknownCommandError, resolveCliCommandRoute } from './command-routing.ts';
import { createTestCliIo } from './core/test-cli-io.ts';
import { createModemCliCommand } from './program.ts';

/** Builds the real command tree from the bundled spec. */
function createRoutingTestProgram(): Command {
    return createModemCliCommand({ io: createTestCliIo(), fetchImplementation: async () => new Response() });
}

describe('CLI command routing', () => {
    it('resolves a nested command path without interpreting its options or positionals', () => {
        const route = resolveCliCommandRoute(createRoutingTestProgram(), ['topics', 'list', '--input', '{}']);

        expect(route).toEqual({ commandPath: ['topics', 'list'] });
    });

    it('reports an unknown root command with the root candidates it could have been', () => {
        const route = resolveCliCommandRoute(createRoutingTestProgram(), ['topcis']);
        const error = createUnknownCommandError(route);

        expect(error.code).toBe('CLI_COMMAND_UNKNOWN');
        expect(error.exitCode).toBe(3);
        expect(error.message).toContain('Unknown command: topcis');
        expect(error.safeDetails).toMatchObject({ command_path: [], candidates: expect.arrayContaining(['topics']) });
        expect(error.nextStep).toEqual({ action: 'show_help', argv: ['modem', '--help'] });
    });

    it('reports an unknown action beneath a known resource against that resource help', () => {
        const route = resolveCliCommandRoute(createRoutingTestProgram(), ['topics', 'lits']);
        const error = createUnknownCommandError(route);

        expect(error.code).toBe('CLI_COMMAND_ACTION_UNKNOWN');
        expect(error.exitCode).toBe(3);
        expect(error.message).toContain('Unknown topics action: lits');
        expect(error.nextStep).toEqual({ action: 'show_help', argv: ['modem', 'topics', '--help'] });
    });

    it('rewrites positional help into the one canonical suffix form', () => {
        const program = createRoutingTestProgram();

        expect(createCanonicalHelpArgv(program, ['help'])).toEqual(['modem', '--help']);
        expect(createCanonicalHelpArgv(program, ['help', 'topics'])).toEqual(['modem', 'topics', '--help']);
        expect(createCanonicalHelpArgv(program, ['topics', 'help', 'list'])).toEqual(['modem', 'topics', 'list', '--help']);
        expect(createCanonicalHelpArgv(program, ['topics', 'list'])).toBeUndefined();
    });
});
