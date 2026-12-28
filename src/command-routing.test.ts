import type { Command } from 'commander';
import {
    adoptAgentCatalog,
    getAgentCatalogExclusions,
    getAgentCatalogProvenance,
    loadAgentCommandDefinitions,
    resetAgentCatalogForTesting,
    type AgentCatalogExclusion,
    type AgentCatalogProvenance,
    type AgentCommandDefinition,
} from './agent/openapi-command-catalog.ts';
import { createCanonicalHelpArgv, createUnknownCommandError, resolveCliCommandRoute } from './command-routing.ts';
import { createTestCliIo } from './core/test-cli-io.ts';
import { createModemCliCommand } from './program.ts';

/** Builds the real command tree against the catalog currently installed in this process. */
function createRoutingTestProgram(): Command {
    return createModemCliCommand({ io: createTestCliIo(), fetchImplementation: async () => new Response() });
}

describe('CLI command routing', () => {
    // The suite deliberately removes the catalog to reach the no-catalog contract, so the setup file's
    // catalog is captured first and reinstalled afterwards; every other suite in this file's process
    // registration order would otherwise inherit an empty catalog.
    let installedDefinitions: readonly AgentCommandDefinition[];
    let installedExclusions: readonly AgentCatalogExclusion[];
    let installedProvenance: AgentCatalogProvenance;
    beforeAll(() => {
        installedDefinitions = loadAgentCommandDefinitions();
        installedExclusions = getAgentCatalogExclusions();
        installedProvenance = getAgentCatalogProvenance();
    });
    afterEach(() => {
        adoptAgentCatalog({ definitions: installedDefinitions, exclusions: installedExclusions }, installedProvenance);
    });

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

    it('reports an unresolved root name as the catalog failure when no catalog is available', () => {
        resetAgentCatalogForTesting();
        const route = resolveCliCommandRoute(createRoutingTestProgram(), ['companies']);
        const error = createUnknownCommandError(route);

        // Without a catalog the generated resources never registered, so a correctly spelled command
        // looks exactly like a misspelled one; only the catalog failure is an honest thing to report.
        expect(error.code).toBe('CLI_CATALOG_UNAVAILABLE');
        expect(error.retryable).toBe(true);
        expect(error.exitCode).toBe(1);
        expect(error.safeDetails).toEqual({ attempted_command: 'companies' });
    });

    it('reports an unresolved action beneath a surviving resource group as the catalog failure', () => {
        resetAgentCatalogForTesting();
        // `topics url` registers without a catalog, so the group exists while nearly all of its actions
        // are missing; calling those unknown actions would send an agent to fix a correct command.
        const route = resolveCliCommandRoute(createRoutingTestProgram(), ['topics', 'list']);
        const error = createUnknownCommandError(route);

        expect(route.commandPath).toEqual(['topics']);
        expect(error.code).toBe('CLI_CATALOG_UNAVAILABLE');
        expect(error.retryable).toBe(true);
        expect(error.exitCode).toBe(1);
        expect(error.safeDetails).toEqual({ attempted_command: 'list' });
    });

    it('rewrites positional help into the one canonical suffix form', () => {
        const program = createRoutingTestProgram();

        expect(createCanonicalHelpArgv(program, ['help'])).toEqual(['modem', '--help']);
        expect(createCanonicalHelpArgv(program, ['help', 'topics'])).toEqual(['modem', 'topics', '--help']);
        expect(createCanonicalHelpArgv(program, ['topics', 'help', 'list'])).toEqual(['modem', 'topics', 'list', '--help']);
        expect(createCanonicalHelpArgv(program, ['topics', 'list'])).toBeUndefined();
    });
});
