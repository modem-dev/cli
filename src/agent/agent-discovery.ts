import type { Command } from 'commander';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { writeBoundedCommandPayload } from '../output/command-output.ts';
import { addJqOutputOption } from '../output/jq-output.ts';
import { agentJsonValueSchema, type AgentJsonObject, type AgentJsonValue } from './agent-command-invocation.ts';
import { getSchemaPropertyNames, supportsDashboardUrl } from './agent-response.ts';
import {
    findAgentCommandDefinition,
    getAgentCatalogProvenance,
    loadAgentCommandDefinitions,
    type AgentCommandDefinition,
} from './openapi-command-catalog.ts';

interface DescribeCommandOptions {
    readonly compact?: boolean;
    readonly inputOnly?: boolean;
    readonly jq?: string;
}

interface CommandListOptions {
    readonly jq?: string;
}

/** Registers stable JSON discovery for all commands or one resource without resolving authentication. */
export function registerAgentCommandDiscovery(program: Command, dependencies: CliCommandDependencies): void {
    const commands = program.command('commands').description('Discover generated agent-first commands');
    commands.action(() => commands.outputHelp());
    addJqOutputOption(
        commands.command('list').description('List generated agent-first commands as JSON').argument('[resource]', 'filter by resource'),
    ).action(async (resource: string | undefined, options: CommandListOptions) => {
        await writeBoundedCommandPayload(dependencies.io, {
            payload: {
                capabilities: {
                    describe: ['compact', 'input_only', 'jq'],
                    jsonl: createJsonlDiscoveryContract(),
                    topic_shortcuts: [
                        {
                            command: 'topics archive',
                            argv: ['modem', 'topics', 'archive', '<topicId>'],
                            canonical_operation_id: 'topics.update',
                        },
                        {
                            command: 'topics unarchive',
                            argv: ['modem', 'topics', 'unarchive', '<topicId>'],
                            canonical_operation_id: 'topics.update',
                        },
                        {
                            command: 'topics url',
                            argv: ['modem', 'topics', 'url', '<topicId>', '--org', '<orgSlug>'],
                            client_side: true,
                        },
                    ],
                },
                commands: filterAgentCommandDefinitions(resource).map((definition) => ({
                    ...describeCommandIdentity(definition),
                    method: definition.method,
                    path: definition.path,
                    input_destination: definition.inputDestination,
                    side_effect: definition.sideEffect,
                    idempotency: definition.idempotency,
                    paginated: definition.paginated,
                    capabilities: getAgentCommandCapabilities(definition),
                })),
            },
            meta: { provenance: { ...getAgentCatalogProvenance() } },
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
            .argument('[action]', 'resource action; omit only for a single-operation root command')
            .option('--compact', 'omit full schemas and examples')
            .option('--input-only', 'return only metadata needed to construct valid input'),
    ).action(async (resource: string, action: string | undefined, options: DescribeCommandOptions) => {
        const definition = findAgentCommandDefinition(resource, action);
        if (definition === undefined) {
            const candidates = filterAgentCommandDefinitions(resource).map(({ command }) => command);
            if (action === undefined) {
                throw new CliExit(`Action required for command resource: ${resource}`, 3, {
                    code: 'CLI_COMMAND_ACTION_REQUIRED',
                    safeDetails: { candidates },
                    nextSteps: [{ action: 'list_commands', argv: ['modem', 'commands', 'list', resource] }],
                });
            }
            throw new CliExit(`Unknown command: ${[resource, action].filter(Boolean).join(' ')}`, 3, {
                code: 'CLI_COMMAND_UNKNOWN',
                safeDetails: { candidates },
                nextSteps: [{ action: 'list_commands', argv: ['modem', 'commands', 'list', resource] }],
            });
        }
        if (options.compact && options.inputOnly) {
            throw new CliExit('--compact and --input-only cannot be combined', 3, {
                code: 'CLI_DESCRIBE_MODE_CONFLICT',
            });
        }
        await writeBoundedCommandPayload(dependencies.io, {
            payload: describeCommand(definition, options),
            meta: {
                operation_id: definition.operationId,
                provenance: { ...getAgentCatalogProvenance() },
            },
            jq: options.jq,
        });
    });
}

/** Builds the requested description variant: input-construction metadata, a compact index, or the full schemas. */
function describeCommand(definition: AgentCommandDefinition, options: DescribeCommandOptions): AgentJsonObject {
    const identity = {
        ...describeCommandIdentity(definition),
        capabilities: getAgentCommandCapabilities(definition),
    };
    const outputAwareIdentity = definition.paginated ? { ...identity, jsonl: createJsonlDiscoveryContract() } : identity;
    if (options.inputOnly) {
        return {
            ...outputAwareIdentity,
            path_parameters: definition.pathParameters.map(({ name, schema }) => ({
                name,
                schema: parseCatalogJsonValue(definition, schema),
            })),
            input_destination: definition.inputDestination,
            input_required: definition.inputRequired,
            input_schema: parseCatalogJsonValue(definition, definition.inputSchema),
        };
    }
    const common = {
        ...outputAwareIdentity,
        method: definition.method,
        path: definition.path,
        input_destination: definition.inputDestination,
        input_required: definition.inputRequired,
        side_effect: definition.sideEffect,
        idempotency: definition.idempotency,
        paginated: definition.paginated,
    };
    return options.compact
        ? {
              ...common,
              path_parameters: definition.pathParameters.map(({ name }) => name),
              input_fields: getSchemaPropertyNames(definition.inputSchema),
              output_fields: getSchemaPropertyNames(definition.outputSchema),
          }
        : {
              ...common,
              path_parameters: definition.pathParameters.map(({ name, schema }) => ({
                  name,
                  schema: parseCatalogJsonValue(definition, schema),
              })),
              input_schema: parseCatalogJsonValue(definition, definition.inputSchema),
              output_schema: parseCatalogJsonValue(definition, definition.outputSchema),
              examples: parseCatalogJsonValue(definition, definition.examples),
          };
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

/** The naming fields every discovery and description payload leads with. */
function describeCommandIdentity(definition: AgentCommandDefinition) {
    return {
        command: definition.command,
        argv: definition.argv,
        operation_id: definition.operationId,
        description: definition.description,
        help_summary: definition.helpSummary,
    };
}

/** Lists execution features supported by one generated command without repeating their implementation details. */
export function getAgentCommandCapabilities(definition: AgentCommandDefinition): readonly string[] {
    return [
        'output_file',
        'jq',
        ...(definition.sideEffect === 'mutation' ? ['dry_run', 'idempotency'] : []),
        ...(definition.paginated ? ['pagination', 'all_pages', 'jsonl'] : []),
        ...(supportsDashboardUrl(definition) ? ['dashboard_url'] : []),
        ...(definition.operationId === 'topics.update' ? ['archive_shortcuts'] : []),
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
        nextSteps: [{ action: 'list_commands', argv: ['modem', 'commands', 'list'] }],
    });
}
