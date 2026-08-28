import type { Command } from 'commander';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { writeBoundedCommandPayload } from '../output/command-output.ts';
import { addJqOutputOption } from '../output/jq-output.ts';
import { agentJsonValueSchema, type AgentJsonObject, type AgentJsonValue } from './agent-command-invocation.ts';
import { supportsDashboardUrl } from './agent-response.ts';
import {
    findAgentCommandDefinition,
    getAgentCatalogProvenance,
    getAgentCatalogSchemaVersion,
    loadAgentCommandDefinitions,
    type AgentCommandDefinition,
} from './openapi-command-catalog.ts';

/** The only option both discovery commands accept: the shared jq projection over the standard envelope. */
interface DiscoveryCommandOptions {
    readonly jq?: string;
}

/** One client-side or canonical-backed shortcut advertised alongside a resource's generated actions. */
interface AgentCommandShortcut {
    readonly command: string;
    readonly argv: readonly string[];
    readonly canonical_operation_id?: string;
    readonly client_side?: boolean;
}

/** Shortcuts that map to a generated operation or run entirely client-side, keyed by resource. */
const shortcutsByResource = new Map<string, readonly AgentCommandShortcut[]>([
    [
        'topics',
        [
            { command: 'topics archive', argv: ['modem', 'topics', 'archive', '<topicId>'], canonical_operation_id: 'topics.update' },
            { command: 'topics unarchive', argv: ['modem', 'topics', 'unarchive', '<topicId>'], canonical_operation_id: 'topics.update' },
            { command: 'topics url', argv: ['modem', 'topics', 'url', '<topicId>', '--org', '<orgSlug>'], client_side: true },
        ],
    ],
]);

/** Operation ids that a canonical-backed shortcut targets, derived once so the table is the only source. */
const canonicalShortcutOperationIds = new Set<string>();
for (const shortcuts of shortcutsByResource.values()) {
    for (const shortcut of shortcuts) {
        if (shortcut.canonical_operation_id !== undefined) canonicalShortcutOperationIds.add(shortcut.canonical_operation_id);
    }
}

/**
 * Registers the two staged discovery levels that precede schema inspection.
 *
 * `modem commands list` returns a compact resource index; `modem commands list <resource>` returns the
 * compact action-selection facts for one resource. Neither resolves authentication or sends a request.
 */
export function registerAgentCommandDiscovery(program: Command, dependencies: CliCommandDependencies): void {
    const commands = program.command('commands').description('Discover generated agent-first commands');
    commands.action(() => commands.outputHelp());
    addJqOutputOption(
        commands.command('list').description('List generated agent-first commands as JSON').argument('[resource]', 'filter by resource'),
    ).action(async (resource: string | undefined, options: DiscoveryCommandOptions) => {
        await writeBoundedCommandPayload(dependencies.io, {
            payload: resource === undefined ? listResourceIndex() : listResourceActions(resource),
            meta: { schema_version: getAgentCatalogSchemaVersion(), catalog_source: getAgentCatalogProvenance().source },
            jq: options.jq,
        });
    });
}

/** Registers exact JSON Schema discovery for one generated command. */
export function registerAgentCommandDescription(program: Command, dependencies: CliCommandDependencies): void {
    addJqOutputOption(
        program
            .command('describe')
            .description('Describe one command with input/output JSON Schema')
            .argument('<resource>', 'command resource')
            .argument('[action]', 'resource action; omit only for a single-operation root command'),
    ).action(async (resource: string, action: string | undefined, options: DiscoveryCommandOptions) => {
        const definition = findAgentCommandDefinition(resource, action);
        if (definition === undefined) {
            const candidates = filterAgentCommandDefinitions(resource).map(({ command }) => command);
            if (action === undefined) {
                throw new CliExit(`Action required for command resource: ${resource}`, 3, {
                    code: 'CLI_COMMAND_ACTION_REQUIRED',
                    safeDetails: { candidates },
                    nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', resource] },
                });
            }
            throw new CliExit(`Unknown command: ${[resource, action].filter(Boolean).join(' ')}`, 3, {
                code: 'CLI_COMMAND_UNKNOWN',
                safeDetails: { candidates },
                nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', resource] },
            });
        }
        await writeBoundedCommandPayload(dependencies.io, {
            payload: describeCommand(definition),
            meta: {
                operation_id: definition.operationId,
                schema_version: getAgentCatalogSchemaVersion(),
                catalog_source: getAgentCatalogProvenance().source,
            },
            jq: options.jq,
        });
    });
}

/** Level 1: names every resource, its short summary, and its generated action names. */
function listResourceIndex(): AgentJsonObject {
    const resources = new Map<string, { summary: string; actions: string[] }>();
    for (const definition of loadAgentCommandDefinitions()) {
        let entry = resources.get(definition.resource);
        if (entry === undefined) {
            entry = { summary: resourceSummary(definition), actions: [] };
            resources.set(definition.resource, entry);
        }
        if (definition.action !== undefined) entry.actions.push(definition.action);
    }
    return {
        resources: [...resources].map(([resource, { summary, actions }]) => ({ resource, summary, actions })),
    };
}

/** Level 2: returns the compact action-selection facts for one resource plus any resource shortcuts. */
function listResourceActions(resource: string) {
    const actions = filterAgentCommandDefinitions(resource).map((definition) => ({
        action: definition.action ?? null,
        command: definition.command,
        summary: definition.helpSummary,
        side_effect: definition.sideEffect,
        capabilities: getAgentCommandCapabilities(definition),
    }));
    const shortcuts = shortcutsByResource.get(resource);
    if (shortcuts === undefined) return { resource, actions };
    return { resource, actions, shortcuts };
}

/** Level 3: the complete minimal contract for exactly one operation. */
function describeCommand(definition: AgentCommandDefinition): AgentJsonObject {
    const description = {
        command: definition.command,
        summary: definition.helpSummary,
        path_parameters: definition.pathParameters.map(({ name, schema }) => ({
            name,
            schema: parseCatalogJsonValue(definition, schema),
        })),
        // Whether `--input` itself is mandatory cannot be inferred from input_schema: an operation can require
        // a request body while every property in it is optional, so the contract states it explicitly.
        input_required: definition.inputRequired,
        input_schema: parseCatalogJsonValue(definition, definition.inputSchema),
        output_schema: parseCatalogJsonValue(definition, definition.outputSchema),
    };
    // Paginated reads accept `--format jsonl`; describe carries the stream contract so agents learn about
    // partial stdout and the exit-code check without a separate discovery call.
    return definition.paginated ? { ...description, jsonl: createJsonlDiscoveryContract() } : description;
}

/**
 * The short summary shown for a resource in the level-1 index, taken from its first-seen definition.
 *
 * A single-operation root command (identify, whoami) has no action, so its own help summary reads better
 * than a generic "Work with" label. This depends on the catalog invariant that a resource with an actionless
 * root definition has exactly that one definition, which `assertAgentResourceGroupingConsistent` enforces at
 * catalog construction — so the first-seen definition is always representative, regardless of iteration order.
 */
function resourceSummary(definition: AgentCommandDefinition): string {
    return definition.action === undefined ? definition.helpSummary : `Work with Modem ${definition.resource}`;
}

/** Describes JSONL as an all-pages stream whose completion is proven by its exit code. */
function createJsonlDiscoveryContract() {
    return {
        argv: ['--format', 'jsonl'],
        scope: 'all_pages',
        stdout: 'resource_records',
        partial_stdout_on_error: true,
        check_exit_code: true,
        incompatible_options: ['--all', '--page', '--jq'],
        incompatible_input_fields: ['page'],
    };
}

/** Lists execution features supported by one generated command without repeating their implementation details. */
function getAgentCommandCapabilities(definition: AgentCommandDefinition): readonly string[] {
    return [
        'output_file',
        'jq',
        ...(definition.sideEffect === 'mutation' ? ['dry_run', 'idempotency'] : []),
        ...(definition.paginated ? ['pagination', 'all_pages', 'jsonl'] : []),
        ...(supportsDashboardUrl(definition) ? ['dashboard_url'] : []),
        ...(canonicalShortcutOperationIds.has(definition.operationId) ? ['archive_shortcuts'] : []),
    ];
}

/** Parses catalog-owned OpenAPI values before they enter generated command discovery output. */
function parseCatalogJsonValue(definition: AgentCommandDefinition, value: AgentCommandDefinition['inputSchema']): AgentJsonValue {
    const result = agentJsonValueSchema.safeParse(value);
    if (result.success) return result.data;
    throw new CliExit(`Bundled schema is invalid for ${definition.command}`, 1, { code: 'CLI_CATALOG_INVALID' });
}

/** Filters discovery by an exact root resource and reports valid roots on mistakes. */
function filterAgentCommandDefinitions(resource: string | undefined): readonly AgentCommandDefinition[] {
    const definitions = loadAgentCommandDefinitions();
    if (resource === undefined) return definitions;
    const matches = definitions.filter((definition) => definition.resource === resource);
    if (matches.length > 0) return matches;
    const resources = [...new Set(definitions.map((definition) => definition.resource))];
    throw new CliExit(`Unknown command resource: ${resource}; expected ${resources.join(', ')}`, 3, {
        code: 'CLI_COMMAND_RESOURCE_UNKNOWN',
        safeDetails: { resources },
        nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list'] },
    });
}
