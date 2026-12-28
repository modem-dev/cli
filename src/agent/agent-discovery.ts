import type { Command } from 'commander';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliSuccessMeta } from '../output/cli-output.ts';
import { writeCommandPayload } from '../output/command-output.ts';
import { addCommandOutputOptions, type CommandOutputOptions } from '../output/output-options.ts';
import { agentJsonValueSchema, type AgentJsonObject, type AgentJsonValue } from './agent-command-invocation.ts';
import { supportsDashboardUrl } from './agent-response.ts';
import { getEnforcedInputSchema } from './command-input-validation.ts';
import {
    findAgentCommandDefinition,
    findTopicArchiveDefinition,
    TOPIC_ARCHIVE_OPERATION_ID,
    type AgentCatalog,
    type AgentCatalogExclusion,
    type AgentCommandDefinition,
} from './openapi-command-catalog.ts';

/** One client-side or canonical-backed shortcut advertised alongside a resource's generated actions. */
interface AgentCommandShortcut {
    readonly command: string;
    readonly argv: readonly string[];
    readonly canonical_operation_id?: string;
    readonly client_side?: boolean;
}

/** A shortcut with the contract `modem describe` shows for it. */
interface DescribedShortcut {
    readonly listing: AgentCommandShortcut;
    readonly operationId: string;
    readonly description: AgentJsonObject;
}

/** The input schema of a command that takes no `--input`. */
const NO_INPUT_SCHEMA = { type: 'object', properties: {}, additionalProperties: false } as const;

/**
 * Lists the shortcuts registered beside one resource's generated actions under one catalog.
 * `topics unarchive` is registered only when the catalog has the archive operation it executes through, so it
 * is listed under the same condition.
 */
function listResourceShortcuts(catalog: AgentCatalog, resource: string): readonly DescribedShortcut[] {
    if (resource !== 'topics') return [];
    const urlShortcut: DescribedShortcut = {
        listing: { command: 'topics url', argv: ['modem', 'topics', 'url', '<topicId>'], client_side: true },
        operationId: 'topics.url',
        description: {
            command: 'topics url',
            summary: 'Print the Modem dashboard URL for a topic',
            path_parameters: [{ name: 'topicId', schema: { type: 'string', format: 'uuid' } }],
            input_required: false,
            input_schema: NO_INPUT_SCHEMA,
            output_schema: {
                type: 'object',
                properties: {
                    topic_id: { type: 'string', format: 'uuid' },
                    organization_slug: { type: 'string' },
                    dashboard_url: { type: 'string', format: 'uri' },
                },
                required: ['topic_id', 'organization_slug', 'dashboard_url'],
            },
        },
    };
    const archive = findTopicArchiveDefinition(catalog);
    if (archive === undefined) return [urlShortcut];
    const unarchiveShortcut: DescribedShortcut = {
        listing: {
            command: 'topics unarchive',
            argv: ['modem', 'topics', 'unarchive', '<topicId>'],
            canonical_operation_id: archive.operationId,
        },
        operationId: archive.operationId,
        description: {
            ...describeCommand(archive),
            command: 'topics unarchive',
            summary: `Unarchive a topic through ${archive.command}`,
            input_schema: NO_INPUT_SCHEMA,
            input_default: { archived: false },
        },
    };
    return [unarchiveShortcut, urlShortcut];
}

/**
 * Registers the two staged discovery levels that precede schema inspection.
 *
 * `modem commands list` returns a compact resource index; `modem commands list <resource>` returns the
 * compact action-selection facts for one resource. Neither resolves authentication or sends a request.
 * `readCatalog` is called only when a command runs, so these commands can register before the catalog exists.
 */
export function registerAgentCommandDiscovery(
    program: Command,
    dependencies: CliCommandDependencies,
    readCatalog: () => AgentCatalog,
): void {
    const commands = program.command('commands').description('Discover generated agent-first commands');
    commands.action(() => commands.outputHelp());
    addCommandOutputOptions(
        commands.command('list').description('List generated agent-first commands').argument('[resource]', 'filter by resource'),
    ).action(async (resource: string | undefined, options: CommandOutputOptions) => {
        const catalog = readCatalog();
        await writeCommandPayload(dependencies.io, {
            payload: resource === undefined ? listResourceIndex(catalog) : listResourceActions(catalog, resource),
            meta: createCommandListMeta(catalog, resource),
            format: options.format,
            jq: options.jq,
        });
    });
}

/**
 * Builds discovery metadata, reporting any spec operation the listing leaves out.
 *
 * An excluded operation exists in the API but has no generated command, so the listing alone would hide
 * it. `excluded_operations` names each one and why; it is omitted when the catalog exposes everything.
 * A resource listing reports only the operations that would have been that resource's commands.
 */
function createCommandListMeta(catalog: AgentCatalog, resource: string | undefined): CliSuccessMeta {
    const meta: CliSuccessMeta = {
        schema_version: catalog.provenance.apiVersion,
        catalog_source: catalog.provenance.source,
    };
    const exclusions = catalog.exclusions.filter((exclusion) => resource === undefined || exclusion.command?.split(' ')[0] === resource);
    if (exclusions.length > 0) meta.excluded_operations = exclusions.map(describeCatalogExclusion);
    return meta;
}

/** Renders one excluded operation with the protocol's snake_case field names, omitting what it never had. */
function describeCatalogExclusion(exclusion: AgentCatalogExclusion): AgentJsonObject {
    const located = { method: exclusion.method, path: exclusion.path };
    const identified = exclusion.operationId === undefined ? located : { ...located, operation_id: exclusion.operationId };
    const named = exclusion.command === undefined ? identified : { ...identified, command: exclusion.command };
    return { ...named, reason: exclusion.reason };
}

/** Registers exact JSON Schema discovery for one generated command; `readCatalog` is called only when it runs. */
export function registerAgentCommandDescription(
    program: Command,
    dependencies: CliCommandDependencies,
    readCatalog: () => AgentCatalog,
): void {
    addCommandOutputOptions(
        program
            .command('describe')
            .description('Describe one command with input/output JSON Schema')
            .argument('<resource>', 'command resource')
            .argument('[action]', 'resource action; omit only for a single-operation root command'),
    ).action(async (resource: string, action: string | undefined, options: CommandOutputOptions) => {
        const catalog = readCatalog();
        const definition = findAgentCommandDefinition(catalog, resource, action);
        const shortcuts = listResourceShortcuts(catalog, resource);
        const shortcut = shortcuts.find(({ listing }) => listing.command === `${resource} ${action}`);
        const described =
            definition === undefined ? shortcut : { operationId: definition.operationId, description: describeCommand(definition) };
        if (described === undefined) {
            const candidates = [
                ...filterAgentCommandDefinitions(catalog, resource).map(({ command }) => command),
                ...shortcuts.map(({ listing }) => listing.command),
            ];
            if (action === undefined) {
                throw new CliExit(`Action required for command resource: ${resource}`, 3, {
                    code: 'CLI_COMMAND_ACTION_REQUIRED',
                    safeDetails: { candidates },
                    nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', resource] },
                });
            }
            throw new CliExit(`Unknown command: ${resource} ${action}`, 3, {
                code: 'CLI_COMMAND_ACTION_UNKNOWN',
                safeDetails: { candidates },
                nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', resource] },
            });
        }
        await writeCommandPayload(dependencies.io, {
            payload: described.description,
            meta: {
                operation_id: described.operationId,
                schema_version: catalog.provenance.apiVersion,
                catalog_source: catalog.provenance.source,
            },
            format: options.format,
            jq: options.jq,
        });
    });
}

/** Level 1: names every resource, its short summary, and its generated action names. */
function listResourceIndex(catalog: AgentCatalog): AgentJsonObject {
    const resources = new Map<string, { summary: string; actions: string[] }>();
    for (const definition of catalog.definitions) {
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
function listResourceActions(catalog: AgentCatalog, resource: string) {
    const actions = filterAgentCommandDefinitions(catalog, resource).map((definition) => ({
        action: definition.action ?? null,
        command: definition.command,
        summary: definition.helpSummary,
        side_effect: definition.sideEffect,
        capabilities: getAgentCommandCapabilities(definition),
    }));
    const shortcuts = listResourceShortcuts(catalog, resource).map(({ listing }) => listing);
    if (shortcuts.length === 0) return { resource, actions };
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
        input_schema: getEnforcedInputSchema(definition),
        output_schema: parseCatalogJsonValue(definition, definition.outputSchema),
    };
    // When `--input` is optional because the CLI supplies one, the contract states exactly what is sent.
    const inputContract = definition.defaultInput === undefined ? description : { ...description, input_default: definition.defaultInput };
    // Paginated reads accept `--format jsonl`; describe carries the stream contract so agents learn about
    // partial stdout and the exit-code check without a separate discovery call.
    return definition.paginated ? { ...inputContract, jsonl: createJsonlDiscoveryContract() } : inputContract;
}

/**
 * The short summary shown for a resource in the level-1 index, taken from its first-seen definition.
 *
 * A single-operation root command (identify, whoami) has no action, so its own help summary reads better
 * than a generic "Work with" label. This depends on the catalog invariant that a resource with an actionless
 * root definition has exactly that one definition, which catalog derivation guarantees by excluding whichever side
 * of a root-and-actions clash loses the resource — so the first-seen definition is always representative, regardless
 * of iteration order.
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
        ...(definition.operationId === TOPIC_ARCHIVE_OPERATION_ID ? ['archive_shortcuts'] : []),
    ];
}

/** Parses catalog-owned OpenAPI values before they enter generated command discovery output. */
function parseCatalogJsonValue(definition: AgentCommandDefinition, value: AgentCommandDefinition['inputSchema']): AgentJsonValue {
    const result = agentJsonValueSchema.safeParse(value);
    if (result.success) return result.data;
    throw new CliExit(`Catalog schema is invalid for ${definition.command}`, 1, { code: 'CLI_CATALOG_INVALID' });
}

/** Filters discovery by an exact root resource and reports valid roots on mistakes. */
function filterAgentCommandDefinitions(catalog: AgentCatalog, resource: string): readonly AgentCommandDefinition[] {
    const { definitions } = catalog;
    const matches = definitions.filter((definition) => definition.resource === resource);
    if (matches.length > 0) return matches;
    const resources = [...new Set(definitions.map((definition) => definition.resource))];
    throw new CliExit(`Unknown command resource: ${resource}; expected ${resources.join(', ')}`, 3, {
        code: 'CLI_COMMAND_UNKNOWN',
        safeDetails: { candidates: resources },
        nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list'] },
    });
}
