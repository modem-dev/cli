import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const MAX_COMMAND_HELP_SUMMARY_LENGTH = 100;
/** Root command names the CLI registers itself, which a catalog resource can never also claim. */
const RESERVED_ROOT_COMMAND_NAMES: ReadonlySet<string> = new Set(['api', 'auth', 'commands', 'describe', 'help', 'skill']);
/** The dedicated archive operation, which the generated `topics archive` command and the unarchive shortcut execute through. */
export const TOPIC_ARCHIVE_OPERATION_ID = 'topics.archive';
/**
 * Hand-written sub-command names, keyed by resource, each mapped to the one operation allowed to claim it.
 *
 * A name mapped to `undefined` belongs to a hand-written command outright. A name mapped to an operation id is
 * one the CLI registers itself only until the spec carries that operation; any other claimant is excluded.
 */
const BUILT_IN_RESOURCE_ACTION_OPERATION_IDS: ReadonlyMap<string, ReadonlyMap<string, string | undefined>> = new Map([
    [
        'topics',
        new Map([
            ['archive', TOPIC_ARCHIVE_OPERATION_ID],
            ['unarchive', undefined],
            ['url', undefined],
        ]),
    ],
    ['integrations', new Map([['connect', undefined]])],
]);
/** Command tokens Commander registers unambiguously: lowercase kebab-case words, no option or argument syntax. */
const COMMAND_TOKEN_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
/** Path parameter names safe to interpolate into a Commander `<argument>` declaration. */
const PATH_PARAMETER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/u;
/** Command registration binds one positional argument, so an operation with more has no CLI shape. */
const MAX_COMMAND_PATH_PARAMETERS = 1;
/** Control and format characters removed from spec prose before it is printed as command help. */
const CATALOG_DISPLAY_CONTROL_PATTERN = /[\p{Cc}\p{Cf}]/gu;
const httpMethodSchema = z.enum(HTTP_METHODS);
const unknownRecordSchema = z.record(z.string(), z.unknown());
const openApiDocumentSchema = z.object({
    openapi: z.string().min(1),
    info: z.object({
        title: z.string().min(1),
        version: z.string().min(1),
    }),
    paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const openApiParameterSchema = z.object({
    in: z.enum(['path', 'query', 'header', 'cookie']),
    name: z.string(),
    required: z.boolean().optional(),
    schema: z.unknown(),
});
/** One OpenAPI operation parameter inspected while generating agent command input schemas. */
export type AgentOpenApiParameter = z.infer<typeof openApiParameterSchema>;
const openApiOperationSchema = z.object({
    operationId: z.string().min(1),
    summary: z.string().min(1).optional(),
    description: z.string().optional(),
    parameters: z.array(openApiParameterSchema).optional(),
    requestBody: z
        .object({
            required: z.boolean().optional(),
            content: z.record(z.string(), z.object({ schema: z.unknown() })),
        })
        .optional(),
    responses: z.record(
        z.string(),
        z.object({
            content: z.record(z.string(), z.object({ schema: z.unknown() })).optional(),
        }),
    ),
});
/** Reads the operation id off an operation that failed the full schema, so its exclusion can still name it. */
const openApiOperationIdSchema = z.object({ operationId: z.string().min(1) });
/** Reads the declared property names of an object JSON Schema without asserting anything else about it. */
const declaredSchemaPropertiesSchema = z.object({ properties: z.record(z.string(), z.unknown()) });

/** HTTP methods represented by the public OpenAPI command catalog. */
export type AgentCommandMethod = z.infer<typeof httpMethodSchema>;

/** One positional path parameter accepted before command options. */
export interface AgentPathParameter {
    readonly name: string;
    readonly schema: unknown;
}

/** Curated example attached to generated command metadata. */
export interface AgentCommandExample {
    readonly description: string;
    readonly argv: readonly string[];
}

/** Input the CLI sends for a command when the caller supplies none. */
export interface AgentCommandDefaultInput {
    readonly [field: string]: string | number | boolean;
}

/** Mechanical OpenAPI command descriptor plus the small curated CLI overlay. */
export interface AgentCommandDefinition {
    readonly resource: string;
    readonly action?: string;
    readonly command: string;
    readonly argv: readonly string[];
    readonly operationId: string;
    readonly description: string;
    readonly helpSummary: string;
    readonly method: AgentCommandMethod;
    readonly path: string;
    readonly pathParameters: readonly AgentPathParameter[];
    readonly inputDestination: 'query' | 'body' | 'none';
    readonly inputRequired: boolean;
    /** Sent when the caller passes no `--input`; its presence is what makes a spec-required body optional here. */
    readonly defaultInput?: AgentCommandDefaultInput;
    readonly inputSchema: unknown;
    readonly outputSchema: unknown;
    readonly sideEffect: 'none' | 'mutation';
    readonly idempotency: 'unsupported' | 'optional';
    readonly paginated: boolean;
    readonly examples: readonly AgentCommandExample[];
}

/** Fields shared by every catalog provenance source. */
interface AgentCatalogProvenanceBase {
    readonly openapi_version: string;
    readonly api_title: string;
    readonly api_version: string;
    readonly sha256: string;
}

/** Provenance for the derived OpenAPI artifact backing this process's command catalog. */
export type AgentCatalogProvenance =
    | (AgentCatalogProvenanceBase & {
          readonly source: 'local_file';
          /** The absolute path of the explicitly pinned local spec file. */
          readonly artifact: string;
      })
    | (AgentCatalogProvenanceBase & {
          readonly source: 'remote_openapi';
          /** The exact public spec URL the artifact was fetched from. */
          readonly artifact: string;
          /** RFC 9110 entity tag returned with the artifact, when the endpoint sent one. */
          readonly etag?: string;
          /** When the artifact was fetched or last revalidated, as an ISO timestamp. */
          readonly fetched_at: string;
      });

/**
 * Why one spec operation produced no generated command.
 *
 * - `operation_invalid`: the operation object is not a usable OpenAPI operation.
 * - `command_name_unusable`: no resource or action token it derives can be registered as a command name.
 * - `built_in_command`: its derived name belongs to a command the CLI registers itself.
 * - `command_name_conflict`: another operation derives the same command name.
 * - `resource_shape_conflict`: its resource would be both a single root command and a group of actions.
 * - `path_parameters_unsupported`: it has more path parameters than a command binds, or one with an unusable name.
 * - `input_constraint_mismatch`: it no longer has the query parameters a hand-written CLI constraint needs.
 */
export type AgentCatalogExclusionReason =
    | 'operation_invalid'
    | 'command_name_unusable'
    | 'built_in_command'
    | 'command_name_conflict'
    | 'resource_shape_conflict'
    | 'path_parameters_unsupported'
    | 'input_constraint_mismatch';

/** One spec operation left out of the generated command set. It stays reachable through `modem api`. */
export interface AgentCatalogExclusion {
    readonly method: AgentCommandMethod;
    readonly path: string;
    readonly operationId?: string;
    /** The command name the operation derived, when it derived one. */
    readonly command?: string;
    readonly reason: AgentCatalogExclusionReason;
}

/** One catalog derived from a spec artifact, before a provenance source is attached. */
export interface DerivedAgentCatalog {
    readonly definitions: readonly AgentCommandDefinition[];
    /** Operations the spec carries that this CLI cannot expose as generated commands, in document order. */
    readonly exclusions: readonly AgentCatalogExclusion[];
    readonly openapiVersion: string;
    readonly apiTitle: string;
    readonly apiVersion: string;
    readonly sha256: string;
}

interface CommandOverlay {
    readonly argv?: readonly string[];
    readonly examples?: readonly AgentCommandExample[];
    readonly defaultInput?: AgentCommandDefaultInput;
}

/** Where one spec operation sits in the document, kept so an exclusion can still name it. */
interface AgentCatalogOperationSource {
    readonly method: AgentCommandMethod;
    readonly path: string;
    readonly operationId?: string;
}

/** One spec operation a definition was built for, kept with what conflict resolution needs to know. */
interface BuiltAgentCatalogOperation extends AgentCatalogOperationSource {
    readonly definition: AgentCommandDefinition;
    /** True when the command name was assigned by hand in the overlay rather than derived from the spec. */
    readonly curatedName: boolean;
}

/** One spec operation no definition could be built for, and why. */
interface UnbuiltAgentCatalogOperation extends AgentCatalogOperationSource {
    readonly definition?: undefined;
    readonly unbuiltReason: AgentCatalogExclusionReason;
}

type AgentCatalogOperation = BuiltAgentCatalogOperation | UnbuiltAgentCatalogOperation;

interface ExactlyOneQueryConstraint {
    readonly fields: readonly [string, string];
}

const EXACTLY_ONE_QUERY_CONSTRAINTS = {
    'groups.list': { fields: ['companyId', 'personId'] },
} satisfies Readonly<Record<string, ExactlyOneQueryConstraint>>;
const exactlyOneQueryConstraintByOperationId = new Map<string, ExactlyOneQueryConstraint>(Object.entries(EXACTLY_ONE_QUERY_CONSTRAINTS));

const COMMAND_OVERLAY = {
    'companies.createCompanies': {
        argv: ['companies', 'create'],
        examples: [
            {
                description: 'Validate one company creation before sending it',
                argv: ['modem', 'companies', 'create', '--input', '{"companies":[{"domain":"acme.example","name":"Acme"}]}', '--dry-run'],
            },
        ],
    },
    'companies.bulkUpdate': {
        examples: [
            {
                description: 'Validate a company batch update before sending it',
                argv: ['modem', 'companies', 'bulk-update', '--input', '{"companies":[{"companyId":"123","isVip":true}]}', '--dry-run'],
            },
        ],
    },
    'people.createPeople': {
        argv: ['people', 'create'],
        examples: [
            {
                description: 'Validate one person creation before sending it',
                argv: [
                    'modem',
                    'people',
                    'create',
                    '--input',
                    '{"people":[{"displayName":"Ada Lovelace","primaryEmail":"ada@example.com"}]}',
                    '--dry-run',
                ],
            },
        ],
    },
    'people.bulkUpdate': {
        examples: [
            {
                description: 'Validate a person batch update before sending it',
                argv: ['modem', 'people', 'bulk-update', '--input', '{"people":[{"personId":"123","isVip":true}]}', '--dry-run'],
            },
        ],
    },
    'identities.identify': {
        argv: ['identify'],
        examples: [
            {
                description: 'Validate an identity upsert before sending it',
                argv: [
                    'modem',
                    'identify',
                    '--input',
                    '{"identifications":[{"person":{"displayName":"Ada Lovelace","email":"ada@example.com"}}]}',
                    '--dry-run',
                ],
            },
        ],
    },
    'topics.getTopicPersons': {
        argv: ['topics', 'get-people'],
    },
    'topics.archive': {
        // The spec requires a body because one route both archives and restores. The command is named for
        // archiving, so a bare `modem topics archive <topicId>` archives, as it did before the route existed.
        defaultInput: { archived: true },
    },
    'topics.update': {
        examples: [
            {
                description: 'Validate a topic mutation without sending it',
                argv: ['modem', 'topics', 'update', '<topicId>', '--input', '{"priority":"high"}', '--dry-run'],
            },
            {
                description: 'Validate topic archive sugar without sending it',
                argv: ['modem', 'topics', 'archive', '<topicId>', '--reason', 'Duplicate topic', '--dry-run'],
            },
            {
                description: 'Validate topic unarchive sugar without sending it',
                argv: ['modem', 'topics', 'unarchive', '<topicId>', '--dry-run'],
            },
        ],
    },
    'whoami.get': {
        // A single-operation resource reads better as a bare verb than `modem whoami get`.
        argv: ['whoami'],
        examples: [
            {
                description: 'Confirm which organization the active credential belongs to',
                argv: ['modem', 'whoami', '--json'],
            },
        ],
    },
    'topics.list': {
        examples: [
            {
                description: 'Stream every matching topic as JSON Lines',
                argv: ['modem', 'topics', 'list', '--input', '{"search":"billing"}', '--format', 'jsonl'],
            },
        ],
    },
} satisfies Readonly<Record<string, CommandOverlay>>;
const commandOverlayByOperationId = new Map<string, CommandOverlay>(Object.entries(COMMAND_OVERLAY));

let cachedAgentCommandDefinitions: readonly AgentCommandDefinition[] | undefined;
let cachedAgentCatalogExclusions: readonly AgentCatalogExclusion[] = [];
let cachedAgentCatalogProvenance: AgentCatalogProvenance | undefined;

/** True once a catalog has been adopted, so registration and routing can tell absence from a bad command. */
export function isAgentCatalogAvailable(): boolean {
    return cachedAgentCommandDefinitions !== undefined;
}

/**
 * Returns the catalog the startup resolver adopted.
 *
 * The CLI ships no spec of its own: the catalog always comes from the remote endpoint, its disk
 * cache, or an explicit local file pin. When none of those resolved, every generated-command and
 * discovery path fails with this one stable, retryable code.
 */
export function loadAgentCommandDefinitions(): readonly AgentCommandDefinition[] {
    if (cachedAgentCommandDefinitions !== undefined) return cachedAgentCommandDefinitions;
    throw new CliExit('The OpenAPI command catalog is unavailable; the spec could not be fetched and no usable cached copy exists', 1, {
        code: 'CLI_CATALOG_UNAVAILABLE',
        retryable: true,
    });
}

/**
 * Parses one OpenAPI artifact and derives the command catalog from it.
 *
 * Every catalog source shares this path, so a remote spec, a cached copy, and a pinned local file pass
 * identical checks. The artifact as a whole is rejected only when it is not a usable OpenAPI document or
 * yields no command at all. Anything wrong with a single operation — a name the CLI already uses, a
 * shape a command cannot bind — excludes that operation and records why, because the spec changes
 * without a CLI release and one new endpoint must not take every other command down with it. What is
 * returned is still safe to register as it stands: no definition can fail while the command tree is built.
 */
export function deriveAgentCatalog(artifactText: string, artifactLabel: 'Remote' | 'Local'): DerivedAgentCatalog {
    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(artifactText);
    } catch (cause) {
        throw new CliExit(`${artifactLabel} OpenAPI command catalog is invalid`, 1, {
            code: 'CLI_CATALOG_INVALID',
            cause,
        });
    }

    const documentResult = openApiDocumentSchema.safeParse(parsedJson);
    if (!documentResult.success) {
        throw new CliExit(`${artifactLabel} OpenAPI command catalog is invalid`, 1, {
            code: 'CLI_CATALOG_INVALID',
            fieldIssues: documentResult.error.issues.map((issue) => ({
                path: issue.path.join('.'),
                message: issue.message,
                code: issue.code,
            })),
        });
    }

    const operations: AgentCatalogOperation[] = [];
    for (const [pathname, pathItem] of Object.entries(documentResult.data.paths)) {
        for (const [rawMethod, rawOperation] of Object.entries(pathItem)) {
            const methodResult = httpMethodSchema.safeParse(rawMethod.toUpperCase());
            if (!methodResult.success) continue;
            const source = { method: methodResult.data, path: pathname };
            const operationResult = openApiOperationSchema.safeParse(rawOperation);
            if (operationResult.success) {
                operations.push(readAgentCatalogOperation(source, operationResult.data));
                continue;
            }
            const operationIdResult = openApiOperationIdSchema.safeParse(rawOperation);
            const unreadable = { ...source, unbuiltReason: 'operation_invalid' } as const;
            operations.push(operationIdResult.success ? { ...unreadable, operationId: operationIdResult.data.operationId } : unreadable);
        }
    }

    const exclusionReasons = resolveAgentCatalogExclusions(operations);
    const definitions: AgentCommandDefinition[] = [];
    const exclusions: AgentCatalogExclusion[] = [];
    for (const operation of operations) {
        const reason = exclusionReasons.get(operation);
        if (reason === undefined && operation.definition !== undefined) definitions.push(operation.definition);
        else if (reason !== undefined) exclusions.push(createAgentCatalogExclusion(operation, reason));
    }
    // A document that parses yet yields nothing is a broken artifact, not a quiet API: adopting it would
    // replace a working cached catalog with an empty command tree.
    if (definitions.length === 0) {
        throw new CliExit(`${artifactLabel} OpenAPI command catalog defines no usable operations`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }

    return {
        definitions,
        exclusions,
        openapiVersion: documentResult.data.openapi,
        apiTitle: documentResult.data.info.title,
        apiVersion: documentResult.data.info.version,
        sha256: createHash('sha256').update(artifactText).digest('hex'),
    };
}

/**
 * Installs one derived catalog as this process's active catalog.
 *
 * The remote catalog resolver calls this before any command is registered; afterwards every sync
 * accessor serves the installed catalog, so one invocation never mixes two catalog versions.
 */
export function adoptAgentCatalog(
    catalog: Pick<DerivedAgentCatalog, 'definitions' | 'exclusions'>,
    provenance: AgentCatalogProvenance,
): void {
    cachedAgentCommandDefinitions = catalog.definitions;
    cachedAgentCatalogExclusions = catalog.exclusions;
    cachedAgentCatalogProvenance = provenance;
}

/** Clears the process-level catalog memo so tests can exercise both catalog sources. */
export function resetAgentCatalogForTesting(): void {
    cachedAgentCommandDefinitions = undefined;
    cachedAgentCatalogExclusions = [];
    cachedAgentCatalogProvenance = undefined;
}

/** Returns the operations the active spec carries that this CLI could not expose as generated commands. */
export function getAgentCatalogExclusions(): readonly AgentCatalogExclusion[] {
    loadAgentCommandDefinitions();
    return cachedAgentCatalogExclusions;
}

/** Returns compact provenance for the exact spec artifact this process derived commands from. */
export function getAgentCatalogProvenance(): AgentCatalogProvenance {
    loadAgentCommandDefinitions();
    if (cachedAgentCatalogProvenance === undefined) {
        throw new CliExit('OpenAPI command catalog provenance is unavailable', 1, {
            code: 'CLI_CATALOG_UNAVAILABLE',
        });
    }
    return cachedAgentCatalogProvenance;
}

/**
 * Returns the single public schema version discovery output carries in envelope metadata.
 *
 * This is the canonical API version from the active spec's `info.version`. The exact artifact
 * SHA-256 stays an internal build-verification detail (see `getAgentCatalogProvenance`) and is
 * deliberately kept out of normal discovery output.
 */
export function getAgentCatalogSchemaVersion(): string {
    return getAgentCatalogProvenance().api_version;
}

/** Finds one command by the exact resource/action tokens accepted by `modem describe`. */
export function findAgentCommandDefinition(resource: string, action?: string): AgentCommandDefinition | undefined {
    return loadAgentCommandDefinitions().find((definition) => definition.resource === resource && definition.action === action);
}

/**
 * Finds the operation the hand-written topic archive shortcuts execute through.
 *
 * That is the dedicated archive operation whenever the active catalog carries it. A catalog from before
 * that route existed (an older cached or pinned spec) falls back to `topics update`, which accepts the
 * same `archived` and `archivedReason` fields, so the shortcuts keep working against either.
 */
export function findTopicArchiveShortcutDefinition(): AgentCommandDefinition | undefined {
    return findAgentCommandDefinition('topics', 'archive') ?? findAgentCommandDefinition('topics', 'update');
}

/**
 * Builds the definition for one well-formed spec operation, or records why it has none.
 *
 * Nothing here throws: an operation this CLI cannot name or constrain is that operation's problem alone.
 */
function readAgentCatalogOperation(
    location: Pick<AgentCatalogOperationSource, 'method' | 'path'>,
    operation: z.infer<typeof openApiOperationSchema>,
): AgentCatalogOperation {
    const source = { ...location, operationId: operation.operationId };
    const pathname = location.path;
    const curatedArgv = commandOverlayByOperationId.get(operation.operationId)?.argv;
    const commandArgv = curatedArgv ?? deriveCommandArgv(operation.operationId, pathname);
    const resource = commandArgv[0];
    if (resource === undefined) return { ...source, unbuiltReason: 'command_name_unusable' };
    const exactlyOneFields = getAgentExactlyOneQueryFields(operation.operationId);
    if (exactlyOneFields !== undefined && findUnusableExactlyOneQueryField(operation.parameters ?? [], exactlyOneFields) !== undefined) {
        return { ...source, unbuiltReason: 'input_constraint_mismatch' };
    }
    return {
        ...source,
        definition: createAgentCommandDefinition(pathname, location.method, operation, resource, commandArgv),
        curatedName: curatedArgv !== undefined,
    };
}

/** Describes one excluded operation for discovery, naming the command it would have been when it derived one. */
function createAgentCatalogExclusion(operation: AgentCatalogOperation, reason: AgentCatalogExclusionReason): AgentCatalogExclusion {
    const located = { method: operation.method, path: operation.path };
    const identified = operation.operationId === undefined ? located : { ...located, operationId: operation.operationId };
    const named = operation.definition === undefined ? identified : { ...identified, command: operation.definition.command };
    return { ...named, reason };
}

/** Combines one OpenAPI operation with its already-resolved CLI command name and curated overlay. */
function createAgentCommandDefinition(
    pathname: string,
    method: AgentCommandMethod,
    operation: z.infer<typeof openApiOperationSchema>,
    resource: string,
    commandArgv: readonly string[],
): AgentCommandDefinition {
    const overlay = commandOverlayByOperationId.get(operation.operationId);
    const pathParameters = (operation.parameters ?? [])
        .filter((parameter) => parameter.in === 'path')
        .map((parameter) => ({ name: parameter.name, schema: parameter.schema }));
    const operationParameters = operation.parameters ?? [];
    const queryParameters = operationParameters.filter((parameter) => parameter.in === 'query');
    const requestSchema = operation.requestBody?.content['application/json']?.schema;
    const inputDestination = requestSchema !== undefined ? 'body' : queryParameters.length > 0 ? 'query' : 'none';
    const queryInputSchema = createAgentQueryInputSchema(operation.operationId, operationParameters);
    const inputSchema = requestSchema ?? queryInputSchema;
    // A curated default only stands in for a request body: it is what the CLI sends when the caller passes none.
    const defaultInput = inputDestination === 'body' ? overlay?.defaultInput : undefined;
    const inputRequired =
        defaultInput === undefined &&
        (operation.requestBody?.required === true ||
            queryParameters.some((parameter) => parameter.required === true) ||
            getAgentExactlyOneQueryFields(operation.operationId) !== undefined);
    const outputSchema = operation.responses['200']?.content?.['application/json']?.schema ?? null;
    const outputSchemaResult = unknownRecordSchema.safeParse(outputSchema);
    const sideEffect = method === 'GET' ? 'none' : 'mutation';
    const summary = sanitizeCatalogDisplayText(operation.summary);
    const description = sanitizeCatalogDisplayText(operation.description) || summary || operation.operationId;

    const definition = {
        resource,
        command: commandArgv.join(' '),
        argv: ['modem', ...commandArgv, ...pathParameters.map(({ name }) => `<${name}>`), ...(inputRequired ? ['--input', '<json>'] : [])],
        operationId: operation.operationId,
        description,
        helpSummary: deriveAgentCommandHelpSummary(summary, description),
        method,
        path: pathname,
        pathParameters,
        inputDestination,
        inputRequired,
        inputSchema,
        outputSchema,
        sideEffect,
        idempotency: sideEffect === 'mutation' ? 'optional' : 'unsupported',
        paginated: outputSchemaResult.success && isPaginatedOperation(queryParameters, outputSchemaResult.data),
        examples: overlay?.examples ?? [],
    } satisfies AgentCommandDefinition;
    const action = commandArgv[1];
    const namedDefinition = action === undefined ? definition : { ...definition, action };
    return defaultInput === undefined ? namedDefinition : { ...namedDefinition, defaultInput };
}

/**
 * Strips characters that would let spec prose control the terminal it is printed in.
 *
 * Descriptions and summaries are the only remote strings the CLI prints verbatim, in Commander help.
 * Control characters there mean ANSI escape sequences — cursor moves, colour, screen clears — and
 * format characters mean invisible or direction-reversing text, both of which let a compromised spec
 * forge what help appears to say. Newlines and tabs are the legitimate layout the markdown needs.
 */
function sanitizeCatalogDisplayText(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    return value.replaceAll(CATALOG_DISPLAY_CONTROL_PATTERN, (character) => (character === '\n' || character === '\t' ? character : ''));
}

/**
 * Picks and bounds the single-line help summary, keeping the full description separate. Descriptions
 * are markdown, so only their first line is safe to promote to a title.
 */
export function deriveAgentCommandHelpSummary(summary: string | undefined, description: string): string {
    const firstDescriptionLine = description
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find(Boolean);
    const normalized = (summary?.trim() || firstDescriptionLine || description).replaceAll(/\s+/gu, ' ').trim();
    if (normalized.length <= MAX_COMMAND_HELP_SUMMARY_LENGTH) return normalized;

    const lastWordBoundary = normalized.lastIndexOf(' ', MAX_COMMAND_HELP_SUMMARY_LENGTH);
    return lastWordBoundary > 0 ? normalized.slice(0, lastWordBoundary) : normalized;
}

/** Derives predictable kebab-case command tokens from an oRPC operation id. */
function deriveCommandArgv(operationId: string, pathname: string): readonly string[] {
    const [operationResource, operationAction] = operationId.split('.', 2);
    const pathResource = pathname.split('/').filter(Boolean)[0];
    const resource = pathResource ?? operationResource;
    if (!resource) return [];
    if (!operationAction) return [resource];
    return [resource, operationAction.replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()];
}

/** Returns the configured exactly-one query fields shared by schema generation and semantic validation. */
export function getAgentExactlyOneQueryFields(operationId: string): readonly [string, string] | undefined {
    return exactlyOneQueryConstraintByOperationId.get(operationId)?.fields;
}

/** Builds one JSON object schema from OpenAPI query parameters plus typed CLI-only constraints. */
export function createAgentQueryInputSchema(operationId: string, operationParameters: readonly AgentOpenApiParameter[]) {
    const exactlyOneFields = getAgentExactlyOneQueryFields(operationId);
    if (exactlyOneFields !== undefined) assertExactlyOneQueryParameters(operationId, operationParameters, exactlyOneFields);

    const queryParameters = operationParameters.filter((parameter) => parameter.in === 'query');
    const properties = Object.fromEntries(queryParameters.map((parameter) => [parameter.name, parameter.schema]));
    const required = queryParameters.filter((parameter) => parameter.required === true).map((parameter) => parameter.name);
    const schema = {
        type: 'object',
        properties,
        additionalProperties: false,
    };
    if (exactlyOneFields === undefined) return required.length === 0 ? schema : { ...schema, required };

    const [firstField, secondField] = exactlyOneFields;
    const oneOf = [
        { required: [firstField], not: { required: [secondField] } },
        { required: [secondField], not: { required: [firstField] } },
    ];
    return required.length === 0 ? { ...schema, oneOf } : { ...schema, required, oneOf };
}

/** Fails schema construction when a constrained field is missing, duplicated, or no longer a query parameter. */
function assertExactlyOneQueryParameters(
    operationId: string,
    operationParameters: readonly AgentOpenApiParameter[],
    fields: readonly [string, string],
): void {
    const field = findUnusableExactlyOneQueryField(operationParameters, fields);
    if (field === undefined) return;
    throw new CliExit(
        `CLI exactly-one query constraint is invalid for ${operationId}: ${field} must appear exactly once as a query parameter`,
        1,
        { code: 'CLI_CATALOG_INVALID' },
    );
}

/** Returns the first constrained field that does not appear exactly once as a query parameter, if any. */
function findUnusableExactlyOneQueryField(
    operationParameters: readonly AgentOpenApiParameter[],
    fields: readonly [string, string],
): string | undefined {
    return fields.find((field) => {
        const matches = operationParameters.filter((parameter) => parameter.name === field);
        return matches.length !== 1 || matches[0]?.in !== 'query';
    });
}

/**
 * Decides which operations produce no generated command, and why.
 *
 * `registerAgentCommands` feeds the surviving definitions straight to Commander, which throws on a duplicate
 * command name, and the CLI adds its own root commands and per-resource sugar around them. Resolving every
 * such clash here, before adoption, is what keeps a spec from being adopted and then taking the whole CLI
 * down while commands are built. The rules run in order, each over what the previous one left:
 *
 * 1. An operation that cannot be a command on its own — no definition, an unregistrable token, a name the
 *    CLI registers itself, path parameters a command cannot bind — is excluded.
 * 2. A command name claimed by several operations goes to the one whose name was curated by hand; with no
 *    single curated claimant none of them gets it, so a request can never be silently rerouted.
 * 3. A resource is either one root command or a group of actions. Given both, a curated root keeps the
 *    resource and its actions are excluded; a derived root is excluded and the actions stay.
 *
 * Names assigned by hand always win because they are the ones documented and scripted against; the excluded
 * operation is new to the CLI and stays reachable through `modem api`.
 */
function resolveAgentCatalogExclusions(
    operations: readonly AgentCatalogOperation[],
): ReadonlyMap<AgentCatalogOperation, AgentCatalogExclusionReason> {
    const exclusionReasons = new Map<AgentCatalogOperation, AgentCatalogExclusionReason>();
    const builtOperations: BuiltAgentCatalogOperation[] = [];
    for (const operation of operations) {
        if (operation.definition === undefined) {
            exclusionReasons.set(operation, operation.unbuiltReason);
            continue;
        }
        const reason = findUnregistrableCommandReason(operation.definition);
        if (reason === undefined) builtOperations.push(operation);
        else exclusionReasons.set(operation, reason);
    }

    const claimantsByCommand = new Map<string, BuiltAgentCatalogOperation[]>();
    for (const operation of builtOperations) {
        const claimants = claimantsByCommand.get(operation.definition.command) ?? [];
        claimants.push(operation);
        claimantsByCommand.set(operation.definition.command, claimants);
    }
    for (const claimants of claimantsByCommand.values()) {
        if (claimants.length === 1) continue;
        const curatedClaimants = claimants.filter((claimant) => claimant.curatedName);
        const owner = curatedClaimants.length === 1 ? curatedClaimants[0] : undefined;
        for (const claimant of claimants) {
            if (claimant !== owner) exclusionReasons.set(claimant, 'command_name_conflict');
        }
    }

    const uniquelyNamedOperations = builtOperations.filter((operation) => !exclusionReasons.has(operation));
    const rootByResource = new Map<string, BuiltAgentCatalogOperation>();
    const resourcesWithActions = new Set<string>();
    for (const operation of uniquelyNamedOperations) {
        if (operation.definition.action === undefined) rootByResource.set(operation.definition.resource, operation);
        else resourcesWithActions.add(operation.definition.resource);
    }
    for (const operation of uniquelyNamedOperations) {
        const root = rootByResource.get(operation.definition.resource);
        if (root === undefined || !resourcesWithActions.has(operation.definition.resource)) continue;
        // Discovery reads a root command's own summary as its resource summary, which is only well defined
        // when that root is the resource's single definition.
        const losesResource = root.curatedName ? operation !== root : operation === root;
        if (losesResource) exclusionReasons.set(operation, 'resource_shape_conflict');
    }
    return exclusionReasons;
}

/** Returns why one definition cannot be registered as a command regardless of what else the spec carries. */
function findUnregistrableCommandReason(definition: AgentCommandDefinition): AgentCatalogExclusionReason | undefined {
    const tokens = definition.action === undefined ? [definition.resource] : [definition.resource, definition.action];
    if (!tokens.every((token) => COMMAND_TOKEN_PATTERN.test(token))) return 'command_name_unusable';
    if (RESERVED_ROOT_COMMAND_NAMES.has(definition.resource)) return 'built_in_command';
    if (definition.action !== undefined && isBuiltInResourceAction(definition, definition.action)) return 'built_in_command';
    if (definition.pathParameters.length > MAX_COMMAND_PATH_PARAMETERS) return 'path_parameters_unsupported';
    if (!definition.pathParameters.every(({ name }) => PATH_PARAMETER_NAME_PATTERN.test(name))) return 'path_parameters_unsupported';
    return undefined;
}

/**
 * True when a hand-written sub-command owns this action name and the definition is not the operation it wraps.
 *
 * The wrapped operation must also be one the hand-written sugar can drive: `topics archive` sends a body
 * carrying `archived`. An operation that reuses the id with another contract is a different operation
 * as far as the CLI is concerned, so the name stays with the hand-written command.
 */
function isBuiltInResourceAction(definition: AgentCommandDefinition, action: string): boolean {
    const builtInActions = BUILT_IN_RESOURCE_ACTION_OPERATION_IDS.get(definition.resource);
    if (builtInActions === undefined || !builtInActions.has(action)) return false;
    if (builtInActions.get(action) !== definition.operationId) return true;
    if (definition.defaultInput === undefined) return true;
    const declaredProperties = declaredSchemaPropertiesSchema.safeParse(definition.inputSchema);
    if (!declaredProperties.success) return true;
    return !Object.keys(definition.defaultInput).every((field) => Object.hasOwn(declaredProperties.data.properties, field));
}

/** Detects the uniform public list envelope and page controls without a manual endpoint list. */
function isPaginatedOperation(parameters: readonly AgentOpenApiParameter[], outputSchema: z.output<typeof unknownRecordSchema>): boolean {
    const queryNames = new Set(parameters.filter((parameter) => parameter.in === 'query').map((parameter) => parameter.name));
    if (!queryNames.has('page') || !queryNames.has('limit')) return false;
    const propertiesResult = unknownRecordSchema.safeParse(outputSchema.properties);
    if (!propertiesResult.success) return false;
    return ['data', 'totalCount', 'page', 'limit'].every((field) => field in propertiesResult.data);
}
