import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CliExit } from './cli-errors.ts';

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
type OpenApiParameter = z.infer<typeof openApiParameterSchema>;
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
                argv: ['modem', 'topics', 'list', '--input', '{"search":"billing"}', '--all', '--format', 'jsonl'],
            },
        ],
    },
} satisfies Readonly<Record<string, CommandOverlay>>;
const commandOverlayByOperationId = new Map<string, CommandOverlay>(Object.entries(COMMAND_OVERLAY));

/** The committed OpenAPI source of truth read by checkouts and published installs. */
const BUNDLED_OPENAPI_PATH = path.resolve(import.meta.dirname, '../openapi/openapi.json');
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
    const queryParameters = (operation.parameters ?? []).filter((parameter) => parameter.in === 'query');
    const requestSchema = operation.requestBody?.content['application/json']?.schema;
    const inputDestination = requestSchema !== undefined ? 'body' : queryParameters.length > 0 ? 'query' : 'none';
    const inputSchema = requestSchema ?? createQueryInputSchema(queryParameters);
    const outputSchema = operation.responses['200']?.content?.['application/json']?.schema ?? null;
    const outputSchemaResult = unknownRecordSchema.safeParse(outputSchema);
    const sideEffect = method === 'GET' ? 'none' : 'mutation';
    const description = operation.description || operation.summary || operation.operationId;

    const definition = {
        resource,
        action: commandArgv[1],
        command: commandArgv.join(' '),
        argv: ['modem', ...commandArgv],
        operationId: operation.operationId,
        description,
        helpSummary: deriveAgentCommandHelpSummary(operation.summary, description),
        method,
        path: pathname,
        pathParameters,
        inputDestination,
        inputRequired: operation.requestBody?.required === true,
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

/** Builds one JSON object schema from OpenAPI query parameters. */
function createQueryInputSchema(parameters: readonly OpenApiParameter[]) {
    if (parameters.length === 0) return { type: 'object', properties: {}, additionalProperties: false };
    const properties = Object.fromEntries(parameters.map((parameter) => [parameter.name, parameter.schema]));
    const required = parameters.filter((parameter) => parameter.required === true).map((parameter) => parameter.name);
    if (required.length === 0) {
        return {
            type: 'object',
            properties,
            additionalProperties: false,
        };
    }
    return {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
    };
}

/** Detects the uniform public list envelope and page controls without a manual endpoint list. */
function isPaginatedOperation(parameters: readonly OpenApiParameter[], outputSchema: z.output<typeof unknownRecordSchema>): boolean {
    const queryNames = new Set(parameters.filter((parameter) => parameter.in === 'query').map((parameter) => parameter.name));
    if (!queryNames.has('page') || !queryNames.has('limit')) return false;
    const propertiesResult = unknownRecordSchema.safeParse(outputSchema.properties);
    if (!propertiesResult.success) return false;
    return ['data', 'totalCount', 'page', 'limit'].every((field) => field in propertiesResult.data);
}
