import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { BUNDLED_OPENAPI_PATH } from '../package-assets.ts';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const MAX_COMMAND_HELP_SUMMARY_LENGTH = 100;
/** Root command names the CLI registers itself, which a catalog resource can never also claim. */
const RESERVED_ROOT_COMMAND_NAMES: ReadonlySet<string> = new Set(['api', 'auth', 'commands', 'describe', 'help', 'skill']);
/** Hand-written sub-commands registered after a resource's generated actions, keyed by resource. */
const RESERVED_RESOURCE_ACTION_NAMES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['topics', new Set(['archive', 'unarchive', 'url'])],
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
          readonly source: 'bundled_openapi';
          readonly artifact: 'openapi/openapi.json';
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

/** One catalog derived from a spec artifact, before a provenance source is attached. */
export interface DerivedAgentCatalog {
    readonly definitions: readonly AgentCommandDefinition[];
    readonly openapiVersion: string;
    readonly apiTitle: string;
    readonly apiVersion: string;
    readonly sha256: string;
}

interface CommandOverlay {
    readonly argv?: readonly string[];
    readonly examples?: readonly AgentCommandExample[];
}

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
let cachedAgentCatalogProvenance: AgentCatalogProvenance | undefined;

/** Loads the bundled OpenAPI artifact and derives the stable agent command catalog. */
export function loadAgentCommandDefinitions(): readonly AgentCommandDefinition[] {
    if (cachedAgentCommandDefinitions !== undefined) return cachedAgentCommandDefinitions;

    let artifactText: string;
    try {
        artifactText = readFileSync(BUNDLED_OPENAPI_PATH, 'utf8');
    } catch (cause) {
        throw new CliExit('Bundled OpenAPI command catalog could not be read', 1, {
            code: 'CLI_CATALOG_UNAVAILABLE',
            cause,
        });
    }
    const derived = deriveAgentCatalog(artifactText, 'Bundled');
    adoptAgentCatalog(derived.definitions, {
        source: 'bundled_openapi',
        artifact: 'openapi/openapi.json',
        openapi_version: derived.openapiVersion,
        api_title: derived.apiTitle,
        api_version: derived.apiVersion,
        sha256: derived.sha256,
    });
    return derived.definitions;
}

/**
 * Parses and validates one OpenAPI artifact and derives the full command catalog from it.
 *
 * Both catalog sources share this path, so a remote spec passes exactly the checks the bundled one
 * does: the document schema, per-operation schemas, the load-time catalog invariants, and the
 * registration invariants command construction depends on. Deriving is therefore a complete accept
 * or reject decision — a spec that survives it cannot fail later while building the command tree.
 */
export function deriveAgentCatalog(artifactText: string, artifactLabel: 'Bundled' | 'Remote'): DerivedAgentCatalog {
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

    const definitions: AgentCommandDefinition[] = [];
    for (const [pathname, pathItem] of Object.entries(documentResult.data.paths)) {
        for (const [rawMethod, rawOperation] of Object.entries(pathItem)) {
            const methodResult = httpMethodSchema.safeParse(rawMethod.toUpperCase());
            if (!methodResult.success) continue;
            const operationResult = openApiOperationSchema.safeParse(rawOperation);
            if (!operationResult.success) {
                throw new CliExit(`${artifactLabel} OpenAPI operation is invalid: ${rawMethod.toUpperCase()} ${pathname}`, 1, {
                    code: 'CLI_CATALOG_INVALID',
                });
            }
            definitions.push(createAgentCommandDefinition(pathname, methodResult.data, operationResult.data));
        }
    }
    assertAgentInputConstraintsCovered(definitions);
    assertAgentResourceGroupingConsistent(definitions);
    assertAgentCommandRegistrationSafe(definitions);

    return {
        definitions,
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
export function adoptAgentCatalog(definitions: readonly AgentCommandDefinition[], provenance: AgentCatalogProvenance): void {
    cachedAgentCommandDefinitions = definitions;
    cachedAgentCatalogProvenance = provenance;
}

/** Clears the process-level catalog memo so tests can exercise both catalog sources. */
export function resetAgentCatalogForTesting(): void {
    cachedAgentCommandDefinitions = undefined;
    cachedAgentCatalogProvenance = undefined;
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

/** Combines one OpenAPI operation with stable CLI naming and examples. */
function createAgentCommandDefinition(
    pathname: string,
    method: AgentCommandMethod,
    operation: z.infer<typeof openApiOperationSchema>,
): AgentCommandDefinition {
    const overlay = commandOverlayByOperationId.get(operation.operationId);
    const commandArgv = overlay?.argv ?? deriveCommandArgv(operation.operationId, pathname);
    const resource = commandArgv[0];
    if (resource === undefined) {
        throw new CliExit(`OpenAPI operation has no CLI resource: ${operation.operationId}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }

    const pathParameters = (operation.parameters ?? [])
        .filter((parameter) => parameter.in === 'path')
        .map((parameter) => ({ name: parameter.name, schema: parameter.schema }));
    const operationParameters = operation.parameters ?? [];
    const queryParameters = operationParameters.filter((parameter) => parameter.in === 'query');
    const requestSchema = operation.requestBody?.content['application/json']?.schema;
    const inputDestination = requestSchema !== undefined ? 'body' : queryParameters.length > 0 ? 'query' : 'none';
    const queryInputSchema = createAgentQueryInputSchema(operation.operationId, operationParameters);
    const inputSchema = requestSchema ?? queryInputSchema;
    const inputRequired =
        operation.requestBody?.required === true ||
        queryParameters.some((parameter) => parameter.required === true) ||
        getAgentExactlyOneQueryFields(operation.operationId) !== undefined;
    const outputSchema = operation.responses['200']?.content?.['application/json']?.schema ?? null;
    const outputSchemaResult = unknownRecordSchema.safeParse(outputSchema);
    const sideEffect = method === 'GET' ? 'none' : 'mutation';
    const summary = sanitizeCatalogDisplayText(operation.summary);
    const description = sanitizeCatalogDisplayText(operation.description) || summary || operation.operationId;

    const definition = {
        resource,
        action: commandArgv[1],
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
    if (definition.action !== undefined) return definition;
    const { action: _omittedAction, ...definitionWithoutAction } = definition;
    return definitionWithoutAction;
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

/** Fails catalog construction when a constrained field is missing, duplicated, or no longer a query parameter. */
function assertExactlyOneQueryParameters(
    operationId: string,
    operationParameters: readonly AgentOpenApiParameter[],
    fields: readonly [string, string],
): void {
    for (const field of fields) {
        const matches = operationParameters.filter((parameter) => parameter.name === field);
        if (matches.length === 1 && matches[0]?.in === 'query') continue;
        throw new CliExit(
            `CLI exactly-one query constraint is invalid for ${operationId}: ${field} must appear exactly once as a query parameter`,
            1,
            { code: 'CLI_CATALOG_INVALID' },
        );
    }
}

/** Fails catalog construction if an operation targeted by a CLI input constraint disappears. */
function assertAgentInputConstraintsCovered(definitions: readonly AgentCommandDefinition[]): void {
    for (const operationId of exactlyOneQueryConstraintByOperationId.keys()) {
        if (definitions.some((definition) => definition.operationId === operationId)) continue;
        throw new CliExit(`CLI input constraint operation is missing from the catalog: ${operationId}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }
}

/**
 * Fails catalog construction when a resource mixes an actionless root command with sub-actions.
 *
 * Discovery treats an actionless definition (identify, whoami) as a single-operation root: its own help
 * summary becomes the resource summary, and it contributes no action name. That is only well-defined when
 * such a resource has exactly one definition. Enforcing it here turns the invariant discovery relies on into
 * a build-time failure rather than an order-dependent, silently misleading resource summary.
 */
function assertAgentResourceGroupingConsistent(definitions: readonly AgentCommandDefinition[]): void {
    const definitionCountByResource = new Map<string, number>();
    for (const definition of definitions) {
        definitionCountByResource.set(definition.resource, (definitionCountByResource.get(definition.resource) ?? 0) + 1);
    }
    for (const definition of definitions) {
        if (definition.action === undefined && (definitionCountByResource.get(definition.resource) ?? 0) > 1) {
            throw new CliExit(`CLI resource mixes a root command with sub-actions: ${definition.resource}`, 1, {
                code: 'CLI_CATALOG_INVALID',
            });
        }
    }
}

/**
 * Fails catalog construction on anything the CLI command tree cannot register.
 *
 * `registerAgentCommands` feeds these definitions straight to Commander, which throws on a duplicate
 * command name, and the CLI adds its own root commands and per-resource sugar around them. Checking the
 * invariants here — while the previous catalog is still the active one — means a remote spec that would
 * break startup is rejected like any other invalid spec and the bundled catalog stays in use, instead of
 * being adopted and then taking the whole CLI down when commands are built.
 */
function assertAgentCommandRegistrationSafe(definitions: readonly AgentCommandDefinition[]): void {
    const seenCommands = new Set<string>();
    for (const definition of definitions) {
        assertAgentCommandToken(definition.resource, definition.operationId);
        if (definition.action !== undefined) assertAgentCommandToken(definition.action, definition.operationId);
        if (RESERVED_ROOT_COMMAND_NAMES.has(definition.resource)) {
            throw new CliExit(`CLI resource collides with a built-in command: ${definition.resource}`, 1, {
                code: 'CLI_CATALOG_INVALID',
            });
        }
        if (definition.action !== undefined && RESERVED_RESOURCE_ACTION_NAMES.get(definition.resource)?.has(definition.action) === true) {
            throw new CliExit(`CLI action collides with a built-in ${definition.resource} command: ${definition.action}`, 1, {
                code: 'CLI_CATALOG_INVALID',
            });
        }
        if (seenCommands.has(definition.command)) {
            throw new CliExit(`CLI command name is claimed by more than one operation: ${definition.command}`, 1, {
                code: 'CLI_CATALOG_INVALID',
            });
        }
        seenCommands.add(definition.command);
        if (definition.pathParameters.length > MAX_COMMAND_PATH_PARAMETERS) {
            throw new CliExit(`CLI command has unsupported multiple path parameters: ${definition.command}`, 1, {
                code: 'CLI_CATALOG_INVALID',
            });
        }
        for (const pathParameter of definition.pathParameters) {
            if (PATH_PARAMETER_NAME_PATTERN.test(pathParameter.name)) continue;
            throw new CliExit(`CLI path parameter name is unusable as an argument: ${definition.command} ${pathParameter.name}`, 1, {
                code: 'CLI_CATALOG_INVALID',
            });
        }
    }
}

/** Rejects a derived command token that Commander would read as an option, argument list, or empty name. */
function assertAgentCommandToken(token: string, operationId: string): void {
    if (COMMAND_TOKEN_PATTERN.test(token)) return;
    throw new CliExit(`CLI command token is not a safe command name: ${operationId} -> ${token}`, 1, {
        code: 'CLI_CATALOG_INVALID',
    });
}

/** Detects the uniform public list envelope and page controls without a manual endpoint list. */
function isPaginatedOperation(parameters: readonly AgentOpenApiParameter[], outputSchema: z.output<typeof unknownRecordSchema>): boolean {
    const queryNames = new Set(parameters.filter((parameter) => parameter.in === 'query').map((parameter) => parameter.name));
    if (!queryNames.has('page') || !queryNames.has('limit')) return false;
    const propertiesResult = unknownRecordSchema.safeParse(outputSchema.properties);
    if (!propertiesResult.success) return false;
    return ['data', 'totalCount', 'page', 'limit'].every((field) => field in propertiesResult.data);
}
