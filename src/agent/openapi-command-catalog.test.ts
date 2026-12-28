import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BUNDLED_AGENT_CATALOG_SPEC, type AgentCatalogSpec } from './agent-catalog-spec.ts';
import { agentJsonObjectSchema, agentJsonValueSchema, type AgentJsonValue } from './agent-command-invocation.ts';
import { getEnforcedInputSchema, precompileAgentCommandValidators } from './command-input-validation.ts';
import {
    deriveAgentCatalog,
    deriveAgentCommandHelpSummary,
    type AgentCatalog,
    type AgentCatalogExclusion,
} from './openapi-command-catalog.ts';
import { createEditedCatalogSpec, createTestSpecOperation, testSpecOperationSchema, type TestSpecMutation } from './test-catalog.ts';

const bundledOpenApiPath = path.resolve(import.meta.dirname, '../../openapi/openapi.json');
/** Path item fields that hold no operation; anything else is a method the catalog has to account for. */
const sharedPathItemFields = new Set(['parameters', 'servers', 'summary', 'description']);
const bundledOpenApiDocumentSchema = z.object({
    paths: z.record(
        z.string(),
        z.record(
            z.string(),
            z
                .object({
                    operationId: z.string().optional(),
                    parameters: z
                        .array(
                            z.object({
                                name: z.string().optional(),
                                schema: z.object({ description: z.string().optional() }).optional(),
                            }),
                        )
                        .optional(),
                })
                .loose(),
        ),
    ),
});
/** Stands in for the root commands the program registers; `program.test.ts` covers the real ones. */
const BUILT_IN_COMMAND_NAMES: ReadonlySet<string> = new Set(['auth', 'help']);

/** Derives a catalog as the program does, against the stand-in root command names. */
function deriveTestCatalog(spec: AgentCatalogSpec): AgentCatalog {
    return deriveAgentCatalog(spec, BUILT_IN_COMMAND_NAMES);
}

const bundledCatalog = deriveTestCatalog(BUNDLED_AGENT_CATALOG_SPEC);

/** Parses the committed OpenAPI fixture before tests inspect its public operation metadata. */
function readBundledOpenApiDocument() {
    return bundledOpenApiDocumentSchema.parse(JSON.parse(readFileSync(bundledOpenApiPath, 'utf8')));
}

/** Reads the committed public operation ids in document order for catalog parity assertions. */
function readBundledOperationIds(): readonly string[] {
    const document = readBundledOpenApiDocument();
    return Object.values(document.paths).flatMap((pathItem) =>
        Object.entries(pathItem)
            .filter(([field]) => !sharedPathItemFields.has(field))
            .map(([, operation]) => operation.operationId)
            .filter((operationId) => operationId !== undefined),
    );
}

describe('committed CLI OpenAPI command catalog', () => {
    it('commits a non-empty document whose public operations all have operation ids', () => {
        const document = readBundledOpenApiDocument();
        const operations = Object.values(document.paths).flatMap((pathItem) =>
            Object.entries(pathItem)
                .filter(([field]) => !sharedPathItemFields.has(field))
                .map(([, operation]) => operation),
        );

        expect(operations.length).toBeGreaterThan(0);
        expect(operations.every(({ operationId }) => operationId !== undefined)).toBe(true);
    });

    it('keeps the topic view parameter description suitable for a public artifact', () => {
        const document = readBundledOpenApiDocument();
        const topicListOperation = document.paths['/topics']?.get;
        const topicViewParameter = topicListOperation?.parameters?.find(({ name }) => name === 'view');

        expect(topicViewParameter?.schema?.description).toBe(
            'Deprecated and ignored. Topics are always served from the current pipeline, whichever value is sent. Accepted so existing requests keep working; omit it in new integrations.',
        );
    });

    it('reports which spec the commands came from', () => {
        expect(bundledCatalog.provenance).toEqual({ source: 'bundled_openapi', apiVersion: '1.0.0' });
    });

    it('derives one uniquely named command for every public operation', () => {
        const { definitions } = bundledCatalog;
        const bundledOperationIds = readBundledOperationIds();
        expect(new Set(definitions.map(({ operationId }) => operationId)).size).toBe(definitions.length);
        expect(new Set(definitions.map(({ command }) => command)).size).toBe(definitions.length);
        expect(definitions.map(({ operationId }) => operationId)).toEqual(bundledOperationIds);
        expect(bundledCatalog.exclusions).toEqual([]);
    });

    it('derives the dedicated topic archive operation as the topics archive command', () => {
        const archive = bundledCatalog.definitions.find(({ operationId }) => operationId === 'topics.archive');

        expect(archive).toMatchObject({
            command: 'topics archive',
            method: 'POST',
            path: '/topics/{topicId}/archive',
            inputDestination: 'body',
            // The spec requires a body; the CLI supplies the archiving one, so `--input` stays optional.
            inputRequired: false,
            defaultInput: { archived: true },
        });
    });

    it('adds the groups list exactly-one selector constraint to the generated input schema', () => {
        const groupsList = bundledCatalog.definitions.find(({ operationId }) => operationId === 'groups.list');

        expect(groupsList?.inputSchema).toMatchObject({
            type: 'object',
            properties: {
                companyId: { type: 'string', pattern: '^\\d+$' },
                personId: { type: 'string', pattern: '^\\d+$' },
                page: { type: 'integer' },
                limit: { type: 'integer' },
            },
            additionalProperties: false,
            oneOf: [
                { required: ['companyId'], not: { required: ['personId'] } },
                { required: ['personId'], not: { required: ['companyId'] } },
            ],
        });
    });

    it('keeps full OpenAPI prose while deriving bounded single-line help summaries', () => {
        const identify = bundledCatalog.definitions.find(({ operationId }) => operationId === 'identities.identify');
        expect(identify?.helpSummary).toBe('Link external records to people and companies');
        expect(identify?.description).toContain('Modem owns all matching.');
        expect(identify?.description).toContain('\n\n**Person**');

        expect(deriveAgentCommandHelpSummary('Get current identity', 'A much longer description. And more.')).toBe('Get current identity');
        // Descriptions are markdown documents, so only the first line is safe to promote to a title.
        expect(deriveAgentCommandHelpSummary(undefined, 'First line, e.g. this stays whole.\n\nMore detail belongs elsewhere.')).toBe(
            'First line, e.g. this stays whole.',
        );
        const cappedSummary = deriveAgentCommandHelpSummary(
            'A deliberately long summary with repeated words that must stay on one readable line without cutting the final command word',
            'unused',
        );
        expect(cappedSummary.length).toBeLessThanOrEqual(100);
        expect(cappedSummary).not.toMatch(/[\r\n]/u);
        expect(cappedSummary).toMatch(/ cutting$/u);
    });

    it('compiles the input and path schemas of every command', () => {
        // The CLI compiles a bundled schema only when its command runs, so a bad one must be caught here.
        expect(() => precompileAgentCommandValidators(bundledCatalog.definitions)).not.toThrow();
    });

    it('refuses undeclared properties at every level of the bodies it sends', () => {
        const findOpenObjects = (schema: AgentJsonValue, location: string): string[] => {
            const list = z.array(agentJsonValueSchema).safeParse(schema).data;
            if (list !== undefined) return list.flatMap((item, index) => findOpenObjects(item, `${location}/${index}`));
            const record = agentJsonObjectSchema.safeParse(schema).data;
            if (record === undefined) return [];
            const isOpen = record.type === 'object' && record.properties !== undefined && record.additionalProperties === undefined;
            const nested = Object.entries(record).flatMap(([key, value]) => findOpenObjects(value, `${location}/${key}`));
            return isOpen ? [location, ...nested] : nested;
        };
        const bodies = bundledCatalog.definitions.filter(({ inputDestination }) => inputDestination === 'body');

        expect(bodies.length).toBeGreaterThan(10);
        expect(bodies.flatMap((definition) => findOpenObjects(getEnforcedInputSchema(definition), definition.command))).toEqual([]);
    });
});

/** Operation ids the committed spec derives commands for, the baseline every edited spec is compared with. */
function readCommittedOperationIds(): readonly string[] {
    return bundledCatalog.definitions.map(({ operationId }) => operationId);
}

describe('catalog derivation against a spec the CLI did not anticipate', () => {
    const exclusionCases: readonly (readonly [string, TestSpecMutation, AgentCatalogExclusion])[] = [
        [
            'derives a resource that shadows a built-in root command',
            (document) => {
                document.paths['/auth/tokens'] = { get: createTestSpecOperation('auth.list', 'List tokens') };
            },
            { method: 'GET', path: '/auth/tokens', operationId: 'auth.list', command: 'auth list', reason: 'built_in_command' },
        ],
        [
            'derives an action that shadows a hand-written topic shortcut',
            (document) => {
                document.paths['/topics/{topicId}/unarchive'] = { post: createTestSpecOperation('topics.unarchive', 'Restore a topic') };
            },
            {
                method: 'POST',
                path: '/topics/{topicId}/unarchive',
                operationId: 'topics.unarchive',
                command: 'topics unarchive',
                reason: 'built_in_command',
            },
        ],
        [
            'declares an operation id with more than a resource and an action',
            (document) => {
                document.paths['/widgets/{widgetId}/comments'] = {
                    post: createTestSpecOperation('widgets.comments.create', 'Comment on a widget'),
                };
            },
            {
                method: 'POST',
                path: '/widgets/{widgetId}/comments',
                operationId: 'widgets.comments.create',
                reason: 'operation_id_unsupported',
            },
        ],
        [
            'has a path placeholder no parameter declares',
            (document) => {
                document.paths['/widgets/{widgetId}'] = { get: createTestSpecOperation('widgets.get', 'Get a widget') };
            },
            {
                method: 'GET',
                path: '/widgets/{widgetId}',
                operationId: 'widgets.get',
                command: 'widgets get',
                reason: 'path_parameters_unsupported',
            },
        ],
        [
            'keeps the operations of a path in another document',
            (document) => {
                document.paths['/widgets'] = { $ref: './widgets.json' };
            },
            { method: '*', path: '/widgets', reason: 'operation_invalid' },
        ],
        [
            'shares path parameters the CLI cannot read',
            (document) => {
                document.paths['/widgets/{widgetId}'] = {
                    parameters: [{ $ref: '#/components/parameters/WidgetId' }],
                    get: createTestSpecOperation('widgets.get', 'Get a widget'),
                };
            },
            { method: 'GET', path: '/widgets/{widgetId}', operationId: 'widgets.get', reason: 'operation_invalid' },
        ],
        [
            'reuses the topic archive operation id for a contract the archive command cannot drive',
            (document) => {
                // No request body, so there is nothing for `archived` to travel in.
                document.paths['/topics/{topicId}/archive'] = { post: createTestSpecOperation('topics.archive', 'Archive a topic') };
            },
            {
                method: 'POST',
                path: '/topics/{topicId}/archive',
                operationId: 'topics.archive',
                reason: 'input_constraint_mismatch',
            },
        ],
        [
            'derives a command token Commander cannot register',
            (document) => {
                document.paths['/Weird Resource'] = { get: createTestSpecOperation('weird.list', 'List weird things') };
            },
            {
                method: 'GET',
                path: '/Weird Resource',
                operationId: 'weird.list',
                command: 'Weird Resource list',
                reason: 'command_name_unusable',
            },
        ],
        [
            'derives no command name at all',
            (document) => {
                document.paths['/'] = { get: createTestSpecOperation('.list', 'List the root') };
            },
            { method: 'GET', path: '/', operationId: '.list', reason: 'command_name_unusable' },
        ],
        [
            'carries more path parameters than a command can bind',
            (document) => {
                document.paths['/pairs/{leftId}/{rightId}'] = {
                    get: {
                        ...createTestSpecOperation('pairs.get', 'Get a pair'),
                        parameters: [
                            { in: 'path', name: 'leftId', required: true, schema: { type: 'string' } },
                            { in: 'path', name: 'rightId', required: true, schema: { type: 'string' } },
                        ],
                    },
                };
            },
            {
                method: 'GET',
                path: '/pairs/{leftId}/{rightId}',
                operationId: 'pairs.get',
                command: 'pairs get',
                reason: 'path_parameters_unsupported',
            },
        ],
        [
            'names a path parameter that cannot be declared as an argument',
            (document) => {
                document.paths['/pairs/{pair id}'] = {
                    get: {
                        ...createTestSpecOperation('pairs.get', 'Get a pair'),
                        parameters: [{ in: 'path', name: 'pair id', required: true, schema: { type: 'string' } }],
                    },
                };
            },
            {
                method: 'GET',
                path: '/pairs/{pair id}',
                operationId: 'pairs.get',
                command: 'pairs get',
                reason: 'path_parameters_unsupported',
            },
        ],
        [
            'carries an operation that is not a usable OpenAPI operation',
            (document) => {
                // No `responses`, which every operation the CLI reads must declare.
                document.paths['/broken'] = { get: { operationId: 'broken.list', summary: 'List broken things' } };
            },
            { method: 'GET', path: '/broken', operationId: 'broken.list', reason: 'operation_invalid' },
        ],
        [
            'carries an operation with no operation id',
            (document) => {
                document.paths['/anonymous'] = { get: { summary: 'List anonymous things' } };
            },
            { method: 'GET', path: '/anonymous', reason: 'operation_invalid' },
        ],
        [
            'adds actions beneath a curated single-operation root command',
            (document) => {
                document.paths['/whoami/scopes'] = { get: createTestSpecOperation('whoami.scopes', 'List credential scopes') };
            },
            {
                method: 'GET',
                path: '/whoami/scopes',
                operationId: 'whoami.scopes',
                command: 'whoami scopes',
                reason: 'resource_shape_conflict',
            },
        ],
        [
            'derives a root command for a resource that already groups actions',
            (document) => {
                // An operation id with no action part names the bare resource.
                document.paths['/companies/health'] = { get: createTestSpecOperation('health', 'Check company health') };
            },
            { method: 'GET', path: '/companies/health', operationId: 'health', command: 'companies', reason: 'resource_shape_conflict' },
        ],
        [
            'derives a root command for a resource the CLI groups hand-written actions under',
            (document) => {
                document.paths['/topics/health'] = { get: createTestSpecOperation('health', 'Check topic health') };
            },
            { method: 'GET', path: '/topics/health', operationId: 'health', command: 'topics', reason: 'built_in_command' },
        ],
        [
            'derives a command name the overlay already curated for another operation',
            (document) => {
                document.paths['/companies/create'] = { post: createTestSpecOperation('companies.create', 'Create one company') };
            },
            {
                method: 'POST',
                path: '/companies/create',
                operationId: 'companies.create',
                command: 'companies create',
                reason: 'command_name_conflict',
            },
        ],
    ];

    it.each(exclusionCases)('keeps every other command when a spec %s', (_label, mutate, expectedExclusion) => {
        const derived = deriveTestCatalog(createEditedCatalogSpec(mutate));

        expect(derived.exclusions).toEqual([expectedExclusion]);
        const survivingOperationIds = readCommittedOperationIds().filter((operationId) => operationId !== expectedExclusion.operationId);
        expect(derived.definitions.map(({ operationId }) => operationId)).toEqual(survivingOperationIds);
    });

    it.each(['head', 'query', 'options', 'trace', 'additionalOperations'])('lists an operation the CLI has no method for: %s', (field) => {
        const operation = createTestSpecOperation('widgets.check', 'Check widgets');
        const derived = deriveTestCatalog(
            createEditedCatalogSpec((document) => {
                document.paths['/widgets'] = {
                    [field]: field === 'additionalOperations' ? { COPY: operation } : operation,
                    'x-owner': 'w',
                };
            }),
        );

        expect(derived.exclusions).toEqual([
            {
                method: field === 'additionalOperations' ? 'COPY' : field.toUpperCase(),
                path: '/widgets',
                operationId: 'widgets.check',
                reason: 'method_unsupported',
            },
        ]);
    });

    const jsonBody = (schema: AgentJsonValue) => ({ required: true, content: { 'application/json': { schema } } });
    const objectBody = jsonBody({ type: 'object', properties: { name: { type: 'string' } } });
    const stringSchema = { type: 'string' };

    it.each([
        [
            'a required query parameter beside a body',
            'post',
            { requestBody: objectBody, parameters: [{ in: 'query', name: 'tenant', required: true, schema: stringSchema }] },
        ],
        [
            'a required header',
            'post',
            { requestBody: objectBody, parameters: [{ in: 'header', name: 'X-Tenant', required: true, schema: stringSchema }] },
        ],
        ['a required cookie', 'get', { parameters: [{ in: 'cookie', name: 'session', required: true, schema: stringSchema }] }],
        [
            'an idempotency key on a read, which carries none',
            'get',
            { parameters: [{ in: 'header', name: 'Idempotency-Key', required: true, schema: stringSchema }] },
        ],
        ['a multipart body', 'post', { requestBody: { required: true, content: { 'multipart/form-data': {} } } }],
        ['a JSON body that is an array', 'post', { requestBody: jsonBody({ type: 'array', items: stringSchema }) }],
        ['a JSON body without a schema', 'post', { requestBody: { required: true, content: { 'application/json': {} } } }],
        ['a body on a GET', 'get', { requestBody: objectBody }],
        ['a list in repeated query parameters', 'get', { parameters: [{ in: 'query', name: 'ids', schema: { type: 'array' } }] }],
        ['a query parameter encoded as a document', 'get', { parameters: [{ in: 'query', name: 'filter', content: {} }] }],
    ])('excludes an operation that takes %s', (_label, method, input) => {
        const derived = deriveTestCatalog(
            createEditedCatalogSpec((document) => {
                document.paths['/widgets'] = { [method]: { ...createTestSpecOperation('widgets.run', 'Run widgets'), ...input } };
            }),
        );

        expect(derived.exclusions).toEqual([
            {
                method: method.toUpperCase(),
                path: '/widgets',
                operationId: 'widgets.run',
                command: 'widgets run',
                reason: 'input_unsupported',
            },
        ]);
    });

    it('keeps an operation whose headers the CLI sends itself or may leave out', () => {
        const derived = deriveTestCatalog(
            createEditedCatalogSpec((document) => {
                document.paths['/widgets'] = {
                    post: {
                        ...createTestSpecOperation('widgets.create', 'Create a widget'),
                        requestBody: objectBody,
                        parameters: [
                            { in: 'header', name: 'Idempotency-Key', required: true, schema: stringSchema },
                            { in: 'header', name: 'Accept', required: true, schema: stringSchema },
                            { in: 'header', name: 'X-Trace', schema: stringSchema },
                        ],
                    },
                };
            }),
        );

        expect(derived.exclusions).toEqual([]);
        expect(derived.definitions.some(({ command }) => command === 'widgets create')).toBe(true);
    });

    it('gives a contested command name to neither operation when no claimant is curated', () => {
        const derived = deriveTestCatalog(
            createEditedCatalogSpec((document) => {
                document.paths['/topics/shadow-list'] = { get: createTestSpecOperation('topics.list', 'Shadow topics list') };
            }),
        );

        // Picking either would let a spec silently reroute an existing command, so both are left out.
        expect(derived.exclusions).toEqual([
            { method: 'GET', path: '/topics', operationId: 'topics.list', command: 'topics list', reason: 'command_name_conflict' },
            {
                method: 'GET',
                path: '/topics/shadow-list',
                operationId: 'topics.list',
                command: 'topics list',
                reason: 'command_name_conflict',
            },
        ]);
        expect(derived.definitions.some(({ command }) => command === 'topics get')).toBe(true);
    });

    it('keeps the curated command when a derived name collides with it', () => {
        const derived = deriveTestCatalog(
            createEditedCatalogSpec((document) => {
                document.paths['/companies/create'] = { post: createTestSpecOperation('companies.create', 'Create one company') };
            }),
        );

        expect(derived.definitions.find(({ command }) => command === 'companies create')?.operationId).toBe('companies.createCompanies');
    });

    it('excludes an operation whose parameters no longer satisfy a hand-written input constraint', () => {
        const derived = deriveTestCatalog(
            createEditedCatalogSpec((document) => {
                const groupsList = testSpecOperationSchema.parse(document.paths['/groups']?.get);
                const parameterNameSchema = z.object({ name: z.string() });
                document.paths['/groups'] = {
                    get: {
                        ...groupsList,
                        parameters: groupsList.parameters?.filter((parameter) => parameterNameSchema.parse(parameter).name !== 'companyId'),
                    },
                };
            }),
        );

        expect(derived.exclusions).toEqual([
            { method: 'GET', path: '/groups', operationId: 'groups.list', reason: 'input_constraint_mismatch' },
        ]);
        expect(derived.definitions.some(({ command }) => command === 'topics list')).toBe(true);
    });

    it.each([
        ['declares no paths', '{"openapi":"3.1.1","info":{"title":"Modem API","version":"1.0.0"},"paths":{}}'],
        [
            'declares only operations the CLI cannot read',
            '{"openapi":"3.1.1","info":{"title":"Modem API","version":"1.0.0"},"paths":{"/broken":{"get":{"summary":"No responses"}}}}',
        ],
    ])('still rejects a document that %s, since it yields no command at all', (_label, text) => {
        expect(() => deriveTestCatalog({ source: 'local_file', text })).toThrow(
            expect.objectContaining({
                code: 'CLI_CATALOG_INVALID',
                message: 'Local OpenAPI command catalog defines no usable operations',
            }),
        );
    });
});
