import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { AgentCatalogSource, AgentCatalogSpec } from './agent-catalog-spec.ts';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
/** Path item fields that are not operations. Every other field but an `x-` extension is an HTTP method. */
const NON_OPERATION_PATH_ITEM_FIELDS: ReadonlySet<string> = new Set(['summary', 'description', 'servers', 'parameters']);
/** Header parameters OpenAPI says are described elsewhere; the CLI sends each of them itself. */
const IMPLICIT_HEADER_NAMES: ReadonlySet<string> = new Set(['accept', 'content-type', 'authorization']);
const MAX_COMMAND_HELP_SUMMARY_LENGTH = 100;
/** The dedicated archive operation, which `topics archive` and `topics unarchive` execute through. */
export const TOPIC_ARCHIVE_OPERATION_ID = 'topics.archive';
/** Sub-command names, keyed by resource, that belong to hand-written commands and no operation can claim. */
const BUILT_IN_RESOURCE_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['topics', new Set(['unarchive', 'url'])],
    ['integrations', new Set(['connect'])],
]);
/** Command tokens Commander registers unambiguously: lowercase kebab-case words, no option or argument syntax. */
const COMMAND_TOKEN_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
/** Path parameter names safe to interpolate into a Commander `<argument>` declaration. */
const PATH_PARAMETER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/u;
/** One `{name}` placeholder in an OpenAPI path template. */
const PATH_PLACEHOLDER_PATTERN = /\{([^{}]*)\}/gu;
/** Command registration binds one positional argument, so an operation with more has no CLI shape. */
const MAX_COMMAND_PATH_PARAMETERS = 1;
/** Control and format characters removed from spec prose before it is printed as command help. */
const CATALOG_DISPLAY_CONTROL_PATTERN = /[\p{Cc}\p{Cf}]/gu;
const httpMethodSchema = z.enum(HTTP_METHODS);
const unknownRecordSchema = z.record(z.string(), z.unknown());
const openApiDocumentSchema = z.object({
    openapi: z.string().min(1),
    info: z.object({ version: z.string().min(1) }),
    paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const openApiParameterSchema = z.object({
    in: z.enum(['path', 'query', 'header', 'cookie']),
    name: z.string(),
    required: z.boolean().optional(),
    style: z.string().optional(),
    schema: z.unknown().optional(),
});
const pathItemParametersSchema = z.array(openApiParameterSchema).default([]);
type AgentOpenApiParameter = z.infer<typeof openApiParameterSchema>;
const openApiOperationSchema = z.object({
    operationId: z.string().min(1),
    summary: z.string().min(1).optional(),
    description: z.string().optional(),
    parameters: z.array(openApiParameterSchema).optional(),
    requestBody: z
        .object({
            required: z.boolean().optional(),
            content: z.record(z.string(), z.object({ schema: z.unknown().optional() })),
        })
        .optional(),
    responses: z.record(
        z.string(),
        z.object({
            content: z.record(z.string(), z.object({ schema: z.unknown().optional() })).optional(),
        }),
    ),
});
type OpenApiOperation = z.infer<typeof openApiOperationSchema>;
/** Reads the operation id off an operation that failed the full schema, so its exclusion can still name it. */
const openApiOperationIdSchema = z.object({ operationId: z.string().min(1) });
/** Reads the declared property names of an object JSON Schema without asserting anything else about it. */
const declaredSchemaPropertiesSchema = z.object({ properties: z.record(z.string(), z.unknown()) });

/** Reads the JSON types a schema declares; a schema that declares none accepts every type. */
const declaredSchemaTypesSchema = z.object({
    type: z.union([z.string().transform((type) => [type]), z.array(z.string())]).optional(),
});

/** HTTP methods represented by the public OpenAPI command catalog. */
type AgentCommandMethod = z.infer<typeof httpMethodSchema>;

/** One positional path parameter accepted before command options. */
export interface AgentPathParameter {
    readonly name: string;
    readonly schema: unknown;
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
    readonly paginated: boolean;
}

/**
 * Why one spec operation produced no generated command.
 *
 * - `operation_invalid`: the operation, or its path item, is not something the CLI can read.
 * - `method_unsupported`: the CLI sends no requests with its HTTP method.
 * - `operation_id_unsupported`: its operation id has more than a resource and an action.
 * - `command_name_unusable`: no resource or action token it derives can be registered as a command name.
 * - `built_in_command`: its derived name belongs to a command the CLI registers itself.
 * - `command_name_conflict`: another operation derives the same command name.
 * - `resource_shape_conflict`: its resource would be both a single root command and a group of actions.
 * - `path_parameters_unsupported`: it has more path parameters than a command binds, one with an unusable name, or a
 *   placeholder in its path that no parameter declares.
 * - `input_unsupported`: it takes input a command cannot send, such as a body that is not a JSON object, a required
 *   header, or a required query parameter beside a body.
 * - `input_constraint_mismatch`: it does not take the input a hand-written CLI constraint or default needs.
 */
export type AgentCatalogExclusionReason =
    | 'operation_invalid'
    | 'method_unsupported'
    | 'operation_id_unsupported'
    | 'command_name_unusable'
    | 'built_in_command'
    | 'command_name_conflict'
    | 'resource_shape_conflict'
    | 'path_parameters_unsupported'
    | 'input_unsupported'
    | 'input_constraint_mismatch';

/** One spec operation left out of the generated command set. It stays reachable through `modem api`. */
export interface AgentCatalogExclusion {
    /** The HTTP method in upper case, or `*` for a path item whose operations are in another document. */
    readonly method: string;
    readonly path: string;
    readonly operationId?: string;
    /** The command name the operation derived, when it derived one. */
    readonly command?: string;
    readonly reason: AgentCatalogExclusionReason;
}

/** Which spec a catalog was derived from. */
export interface AgentCatalogProvenance {
    readonly source: AgentCatalogSource;
    readonly apiVersion: string;
}

/** The generated commands one spec yields, the operations it carries that yield none, and which spec that was. */
export interface AgentCatalog {
    readonly definitions: readonly AgentCommandDefinition[];
    /** Operations the spec carries that this CLI cannot expose as generated commands, in document order. */
    readonly exclusions: readonly AgentCatalogExclusion[];
    readonly provenance: AgentCatalogProvenance;
}

interface CommandOverlay {
    readonly argv?: readonly string[];
    readonly defaultInput?: AgentCommandDefaultInput;
}

/** Where one spec operation sits in the document, kept so an exclusion can still name it. */
interface AgentCatalogOperationSource {
    readonly method: string;
    readonly path: string;
    readonly operationId?: string;
}

/** One spec operation a definition was built for, kept with what conflict resolution needs to know. */
interface BuiltAgentCatalogOperation extends AgentCatalogOperationSource {
    readonly definition: AgentCommandDefinition;
    /** True when the command name was assigned by hand in the overlay rather than derived from the spec. */
    readonly curatedName: boolean;
    /** False when the operation takes input a command cannot send. */
    readonly inputSupported: boolean;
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
    'companies.createCompanies': { argv: ['companies', 'create'] },
    'people.createPeople': { argv: ['people', 'create'] },
    'identities.identify': { argv: ['identify'] },
    'topics.getTopicPersons': { argv: ['topics', 'get-people'] },
    // The spec requires a body because one route both archives and restores. The command is named for
    // archiving, so a bare `modem topics archive <topicId>` archives.
    [TOPIC_ARCHIVE_OPERATION_ID]: { defaultInput: { archived: true } },
    // A single-operation resource reads better as a bare verb than `modem whoami get`.
    'whoami.get': { argv: ['whoami'] },
} satisfies Readonly<Record<string, CommandOverlay>>;
const commandOverlayByOperationId = new Map<string, CommandOverlay>(Object.entries(COMMAND_OVERLAY));

/**
 * Derives the command catalog from one OpenAPI document.
 *
 * `builtInCommandNames` are the root command names already registered, which no operation can claim. The
 * bundled spec and an override pass identical checks. The document as a whole is rejected with
 * `CLI_CATALOG_INVALID` only when it is not a usable OpenAPI document or yields no command at all. Anything
 * wrong with a single operation — a name the CLI already uses, a shape a command cannot bind — excludes
 * that operation and records why, so one new endpoint never takes every other command down with it. What
 * is returned is safe to register as it stands: no definition can fail while the command tree is built.
 */
export function deriveAgentCatalog(spec: AgentCatalogSpec, builtInCommandNames: ReadonlySet<string>): AgentCatalog {
    const specLabel = spec.source === 'bundled_openapi' ? 'Bundled' : 'Local';
    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(spec.text);
    } catch (cause) {
        throw new CliExit(`${specLabel} OpenAPI command catalog is not valid JSON`, 1, {
            code: 'CLI_CATALOG_INVALID',
            safeDetails: { reason: cause instanceof Error ? cause.message : 'not valid JSON' },
            cause,
        });
    }

    const documentResult = openApiDocumentSchema.safeParse(parsedJson);
    if (!documentResult.success) {
        throw new CliExit(`${specLabel} OpenAPI command catalog is not an OpenAPI document`, 1, {
            code: 'CLI_CATALOG_INVALID',
            safeDetails: { reason: z.prettifyError(documentResult.error) },
            fieldIssues: documentResult.error.issues.map((issue) => ({
                path: issue.path.join('.'),
                message: issue.message,
                code: issue.code,
            })),
        });
    }

    const operations: AgentCatalogOperation[] = [];
    for (const [pathname, pathItem] of Object.entries(documentResult.data.paths)) {
        operations.push(...readPathItemOperations(pathname, pathItem));
    }

    const exclusionReasons = resolveAgentCatalogExclusions(operations, builtInCommandNames);
    const definitions: AgentCommandDefinition[] = [];
    const exclusions: AgentCatalogExclusion[] = [];
    for (const operation of operations) {
        const reason = exclusionReasons.get(operation);
        if (reason === undefined && operation.definition !== undefined) definitions.push(operation.definition);
        else if (reason !== undefined) exclusions.push(createAgentCatalogExclusion(operation, reason));
    }
    // A document that parses yet yields nothing is a broken spec, not a quiet API.
    if (definitions.length === 0) {
        throw new CliExit(`${specLabel} OpenAPI command catalog defines no usable operations`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }

    return {
        definitions,
        exclusions,
        provenance: {
            source: spec.source,
            apiVersion: documentResult.data.info.version,
        },
    };
}

/** Finds one command by the exact resource/action tokens accepted by `modem describe`. */
export function findAgentCommandDefinition(catalog: AgentCatalog, resource: string, action?: string): AgentCommandDefinition | undefined {
    return catalog.definitions.find((definition) => definition.resource === resource && definition.action === action);
}

/** Finds the operation `topics unarchive` executes through; without it the CLI has no such command. */
export function findTopicArchiveDefinition(catalog: AgentCatalog): AgentCommandDefinition | undefined {
    return catalog.definitions.find((definition) => definition.operationId === TOPIC_ARCHIVE_OPERATION_ID);
}

/** Reads every operation of one path item, whatever its method, so none is dropped without a record. */
function readPathItemOperations(pathname: string, pathItem: z.output<typeof unknownRecordSchema>): readonly AgentCatalogOperation[] {
    const sharedParameters = pathItemParametersSchema.safeParse(pathItem.parameters);
    return Object.entries(pathItem)
        .filter(([field]) => !NON_OPERATION_PATH_ITEM_FIELDS.has(field) && !field.startsWith('x-'))
        .flatMap(([field, rawOperation]): readonly AgentCatalogOperation[] => {
            if (field === '$ref') return [{ method: '*', path: pathname, unbuiltReason: 'operation_invalid' }];
            // OpenAPI 3.2 lists methods it has no field for by name, under this one.
            const additional = field === 'additionalOperations' ? unknownRecordSchema.safeParse(rawOperation) : undefined;
            const operations = additional?.success ? Object.entries(additional.data) : [[field, rawOperation] as const];
            return operations.map(([method, operation]) =>
                readPathItemOperation(
                    pathname,
                    method.toUpperCase(),
                    openApiOperationSchema.safeParse(operation).data,
                    openApiOperationIdSchema.safeParse(operation).data?.operationId,
                    sharedParameters.data,
                ),
            );
        });
}

/** Builds one operation with its path item's parameters merged in, or records why it cannot be read. */
function readPathItemOperation(
    pathname: string,
    method: string,
    operation: OpenApiOperation | undefined,
    operationId: string | undefined,
    sharedParameters: readonly AgentOpenApiParameter[] | undefined,
): AgentCatalogOperation {
    const location = { method, path: pathname };
    const source = operationId === undefined ? location : { ...location, operationId };
    const methodResult = httpMethodSchema.safeParse(method);
    if (!methodResult.success) return { ...source, unbuiltReason: 'method_unsupported' };
    if (operation === undefined || sharedParameters === undefined) return { ...source, unbuiltReason: 'operation_invalid' };
    const ownParameters = operation.parameters ?? [];
    const inheritedParameters = sharedParameters.filter(
        (shared) => !ownParameters.some((own) => own.name === shared.name && own.in === shared.in),
    );
    return readAgentCatalogOperation(pathname, methodResult.data, {
        ...operation,
        parameters: [...inheritedParameters, ...ownParameters],
    });
}

/**
 * Builds the definition for one well-formed spec operation, or records why it has none.
 *
 * Nothing here throws: an operation this CLI cannot name or constrain is that operation's problem alone.
 */
function readAgentCatalogOperation(pathname: string, method: AgentCommandMethod, operation: OpenApiOperation): AgentCatalogOperation {
    const source = { method, path: pathname, operationId: operation.operationId };
    const overlay = commandOverlayByOperationId.get(operation.operationId);
    if (overlay?.argv === undefined && operation.operationId.split('.').length > 2) {
        return { ...source, unbuiltReason: 'operation_id_unsupported' };
    }
    const commandArgv = overlay?.argv ?? deriveCommandArgv(operation.operationId, pathname);
    const resource = commandArgv[0];
    if (resource === undefined) return { ...source, unbuiltReason: 'command_name_unusable' };
    const exactlyOneFields = getAgentExactlyOneQueryFields(operation.operationId);
    if (exactlyOneFields !== undefined && !hasExactlyOneQueryFields(operation.parameters ?? [], exactlyOneFields)) {
        return { ...source, unbuiltReason: 'input_constraint_mismatch' };
    }
    if (overlay?.defaultInput !== undefined && !acceptsDefaultInput(operation, overlay.defaultInput)) {
        return { ...source, unbuiltReason: 'input_constraint_mismatch' };
    }
    return {
        ...source,
        definition: createAgentCommandDefinition(pathname, method, operation, resource, commandArgv),
        curatedName: overlay?.argv !== undefined,
        inputSupported: hasSupportedInput(method, operation),
    };
}

/** True when a body declares every field the CLI sends by default. */
function acceptsDefaultInput(operation: OpenApiOperation, defaultInput: AgentCommandDefaultInput): boolean {
    const declared = declaredSchemaPropertiesSchema.safeParse(operation.requestBody?.content['application/json']?.schema);
    return declared.success && Object.keys(defaultInput).every((field) => Object.hasOwn(declared.data.properties, field));
}

/**
 * True when a command can send everything the operation requires, in the form the operation expects.
 *
 * `--input` is one JSON object, sent either as a JSON body or as query parameters. An optional parameter the
 * CLI cannot send does not exclude an operation: the request is correct without it.
 */
function hasSupportedInput(method: AgentCommandMethod, operation: OpenApiOperation): boolean {
    const parameters = operation.parameters ?? [];
    const unsendableParameter = parameters.some((parameter) => {
        switch (parameter.in) {
            case 'path':
                return parameter.schema === undefined;
            case 'query':
                return operation.requestBody === undefined ? !isSupportedQueryParameter(parameter) : parameter.required === true;
            case 'header':
                return parameter.required === true && !isHeaderSentByCli(method, parameter.name.toLowerCase());
            case 'cookie':
                return parameter.required === true;
        }
    });
    if (unsendableParameter) return false;
    if (operation.requestBody === undefined) return true;
    // `fetch` refuses a GET with a body.
    if (method === 'GET') return false;
    const bodySchema = unknownRecordSchema.safeParse(operation.requestBody.content['application/json']?.schema);
    return bodySchema.success && (readDeclaredTypes(bodySchema.data)?.includes('object') ?? true);
}

/** True for the headers every generated request carries. */
function isHeaderSentByCli(method: AgentCommandMethod, headerName: string): boolean {
    return IMPLICIT_HEADER_NAMES.has(headerName) || (method !== 'GET' && headerName === 'idempotency-key');
}

/** Arrays and objects are sent in bracket notation, which only the `deepObject` style describes. */
function isSupportedQueryParameter(parameter: AgentOpenApiParameter): boolean {
    if (parameter.schema === undefined) return false;
    const types = readDeclaredTypes(parameter.schema) ?? [];
    return parameter.style === 'deepObject' || !(types.includes('array') || types.includes('object'));
}

/** Reads the JSON types a schema declares, or undefined when it declares none. */
function readDeclaredTypes(schema: AgentOpenApiParameter['schema']): readonly string[] | undefined {
    return declaredSchemaTypesSchema.safeParse(schema).data?.type;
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
    operation: OpenApiOperation,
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
        paginated: outputSchemaResult.success && isPaginatedOperation(queryParameters, outputSchemaResult.data),
    } satisfies AgentCommandDefinition;
    const action = commandArgv[1];
    const namedDefinition = action === undefined ? definition : { ...definition, action };
    return defaultInput === undefined ? namedDefinition : { ...namedDefinition, defaultInput };
}

/**
 * Strips characters that would let spec prose control the terminal it is printed in.
 *
 * Descriptions and summaries are the only spec strings the CLI prints verbatim, in Commander help.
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
    const [operationResource, operationAction] = operationId.split('.');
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
function createAgentQueryInputSchema(operationId: string, operationParameters: readonly AgentOpenApiParameter[]) {
    const exactlyOneFields = getAgentExactlyOneQueryFields(operationId);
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

/** True when each constrained field appears exactly once, as a query parameter. */
function hasExactlyOneQueryFields(operationParameters: readonly AgentOpenApiParameter[], fields: readonly [string, string]): boolean {
    return fields.every((field) => {
        const matches = operationParameters.filter((parameter) => parameter.name === field);
        return matches.length === 1 && matches[0]?.in === 'query';
    });
}

/**
 * Decides which operations produce no generated command, and why.
 *
 * `registerAgentCommands` feeds the surviving definitions straight to Commander, which throws on a duplicate
 * command name, and the CLI adds its own root commands and per-resource sugar around them. Resolving every
 * such clash here is what keeps a spec from taking the whole CLI down while commands are built. The rules run
 * in order, each over what the previous one left:
 *
 * 1. An operation that cannot be a command on its own — no definition, an unregistrable token, a name the
 *    CLI registers itself, path parameters a command cannot bind, input it cannot send — is excluded.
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
    builtInCommandNames: ReadonlySet<string>,
): ReadonlyMap<AgentCatalogOperation, AgentCatalogExclusionReason> {
    const exclusionReasons = new Map<AgentCatalogOperation, AgentCatalogExclusionReason>();
    const builtOperations: BuiltAgentCatalogOperation[] = [];
    for (const operation of operations) {
        if (operation.definition === undefined) {
            exclusionReasons.set(operation, operation.unbuiltReason);
            continue;
        }
        const reason = findUnregistrableCommandReason(operation, builtInCommandNames);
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
function findUnregistrableCommandReason(
    { definition, inputSupported }: BuiltAgentCatalogOperation,
    builtInCommandNames: ReadonlySet<string>,
): AgentCatalogExclusionReason | undefined {
    const tokens = definition.action === undefined ? [definition.resource] : [definition.resource, definition.action];
    if (!tokens.every((token) => COMMAND_TOKEN_PATTERN.test(token))) return 'command_name_unusable';
    if (builtInCommandNames.has(definition.resource)) return 'built_in_command';
    const builtInActions = BUILT_IN_RESOURCE_ACTIONS.get(definition.resource);
    // The CLI always registers these resources as groups, so no operation can claim one as a root command either.
    const isBuiltIn = definition.action === undefined ? builtInActions !== undefined : builtInActions?.has(definition.action);
    if (isBuiltIn) return 'built_in_command';
    if (definition.pathParameters.length > MAX_COMMAND_PATH_PARAMETERS) return 'path_parameters_unsupported';
    if (!definition.pathParameters.every(({ name }) => PATH_PARAMETER_NAME_PATTERN.test(name))) return 'path_parameters_unsupported';
    const placeholders = [...definition.path.matchAll(PATH_PLACEHOLDER_PATTERN)].map((match) => match[1]);
    const declaredNames = definition.pathParameters.map(({ name }) => name);
    if (placeholders.length !== declaredNames.length || !declaredNames.every((name) => placeholders.includes(name))) {
        return 'path_parameters_unsupported';
    }
    return inputSupported ? undefined : 'input_unsupported';
}

/** Detects the uniform public list envelope and page controls without a manual endpoint list. */
function isPaginatedOperation(parameters: readonly AgentOpenApiParameter[], outputSchema: z.output<typeof unknownRecordSchema>): boolean {
    const queryNames = new Set(parameters.filter((parameter) => parameter.in === 'query').map((parameter) => parameter.name));
    if (!queryNames.has('page') || !queryNames.has('limit')) return false;
    const propertiesResult = unknownRecordSchema.safeParse(outputSchema.properties);
    if (!propertiesResult.success) return false;
    return ['data', 'totalCount', 'page', 'limit'].every((field) => field in propertiesResult.data);
}
