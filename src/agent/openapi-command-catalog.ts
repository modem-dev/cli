import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { BUNDLED_OPENAPI_PATH } from '../package-assets.ts';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const MAX_COMMAND_HELP_SUMMARY_LENGTH = 100;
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

/** Provenance for the derived OpenAPI artifact shipped with this CLI installation. */
export interface AgentCatalogProvenance {
    readonly source: 'bundled_openapi';
    readonly artifact: 'openapi/openapi.json';
    readonly openapi_version: string;
    readonly api_title: string;
    readonly api_version: string;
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
    let parsedJson: unknown;
    try {
        artifactText = readFileSync(BUNDLED_OPENAPI_PATH, 'utf8');
        parsedJson = JSON.parse(artifactText);
    } catch (cause) {
        throw new CliExit('Bundled OpenAPI command catalog could not be read', 1, {
            code: 'CLI_CATALOG_UNAVAILABLE',
            cause,
        });
    }

    const documentResult = openApiDocumentSchema.safeParse(parsedJson);
    if (!documentResult.success) {
        throw new CliExit('Bundled OpenAPI command catalog is invalid', 1, {
            code: 'CLI_CATALOG_INVALID',
            fieldIssues: documentResult.error.issues.map((issue) => ({
                path: issue.path.join('.'),
                message: issue.message,
                code: issue.code,
            })),
        });
    }

    cachedAgentCatalogProvenance = {
        source: 'bundled_openapi',
        artifact: 'openapi/openapi.json',
        openapi_version: documentResult.data.openapi,
        api_title: documentResult.data.info.title,
        api_version: documentResult.data.info.version,
        sha256: createHash('sha256').update(artifactText).digest('hex'),
    };
    const definitions: AgentCommandDefinition[] = [];
    for (const [pathname, pathItem] of Object.entries(documentResult.data.paths)) {
        for (const [rawMethod, rawOperation] of Object.entries(pathItem)) {
            const methodResult = httpMethodSchema.safeParse(rawMethod.toUpperCase());
            if (!methodResult.success) continue;
            const operationResult = openApiOperationSchema.safeParse(rawOperation);
            if (!operationResult.success) {
                throw new CliExit(`Bundled OpenAPI operation is invalid: ${rawMethod.toUpperCase()} ${pathname}`, 1, {
                    code: 'CLI_CATALOG_INVALID',
                });
            }
            definitions.push(createAgentCommandDefinition(pathname, methodResult.data, operationResult.data));
        }
    }
    assertAgentInputConstraintsCovered(definitions);
    assertAgentResourceGroupingConsistent(definitions);

    cachedAgentCommandDefinitions = definitions;
    return definitions;
}

/** Returns compact provenance for the exact bundled spec used to derive command discovery. */
export function getAgentCatalogProvenance(): AgentCatalogProvenance {
    loadAgentCommandDefinitions();
    if (cachedAgentCatalogProvenance === undefined) {
        throw new CliExit('Bundled OpenAPI command catalog provenance is unavailable', 1, {
            code: 'CLI_CATALOG_UNAVAILABLE',
        });
    }
    return cachedAgentCatalogProvenance;
}

/**
 * Returns the single public schema version discovery output carries in envelope metadata.
 *
 * This is the canonical API version from the bundled spec's `info.version`. The exact artifact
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
        throw new CliExit(`Bundled OpenAPI operation has no CLI resource: ${operation.operationId}`, 1, {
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
    const description = operation.description || operation.summary || operation.operationId;

    const definition = {
        resource,
        action: commandArgv[1],
        command: commandArgv.join(' '),
        argv: ['modem', ...commandArgv, ...pathParameters.map(({ name }) => `<${name}>`), ...(inputRequired ? ['--input', '<json>'] : [])],
        operationId: operation.operationId,
        description,
        helpSummary: deriveAgentCommandHelpSummary(operation.summary, description),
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

/** Detects the uniform public list envelope and page controls without a manual endpoint list. */
function isPaginatedOperation(parameters: readonly AgentOpenApiParameter[], outputSchema: z.output<typeof unknownRecordSchema>): boolean {
    const queryNames = new Set(parameters.filter((parameter) => parameter.in === 'query').map((parameter) => parameter.name));
    if (!queryNames.has('page') || !queryNames.has('limit')) return false;
    const propertiesResult = unknownRecordSchema.safeParse(outputSchema.properties);
    if (!propertiesResult.success) return false;
    return ['data', 'totalCount', 'page', 'limit'].every((field) => field in propertiesResult.data);
}
