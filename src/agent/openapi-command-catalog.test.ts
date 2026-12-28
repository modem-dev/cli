import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BUNDLED_AGENT_CATALOG_SPEC, type AgentCatalogSpec } from './agent-catalog-spec.ts';
import { precompileAgentCommandValidators } from './command-input-validation.ts';
import {
    createAgentQueryInputSchema,
    deriveAgentCatalog,
    deriveAgentCommandHelpSummary,
    type AgentCatalog,
    type AgentCatalogExclusion,
    type AgentOpenApiParameter,
} from './openapi-command-catalog.ts';
import { createEditedCatalogSpec, createTestSpecOperation, testSpecOperationSchema, type TestSpecMutation } from './test-catalog.ts';

const bundledOpenApiPath = path.resolve(import.meta.dirname, '../../openapi/openapi.json');
const publicOperationMethods = new Set(['get', 'post', 'put', 'patch', 'delete']);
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
                .passthrough(),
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
            .filter(([method]) => publicOperationMethods.has(method))
            .map(([, operation]) => operation.operationId)
            .filter((operationId) => operationId !== undefined),
    );
}

describe('committed CLI OpenAPI command catalog', () => {
    it('commits a non-empty document whose public operations all have operation ids', () => {
        const document = readBundledOpenApiDocument();
        const operations = Object.values(document.paths).flatMap((pathItem) =>
            Object.entries(pathItem)
                .filter(([method]) => publicOperationMethods.has(method))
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

    it('identifies a spec by its contents, whatever its formatting', () => {
        // The committed file is indented and the bundled copy is not, yet both are the same spec.
        const committedText = readFileSync(bundledOpenApiPath, 'utf8');
        const committed = deriveTestCatalog({ source: 'local_file', text: committedText });
        const compactDigest = createHash('sha256')
            .update(JSON.stringify(JSON.parse(committedText)))
            .digest('hex');

        expect(bundledCatalog.provenance).toEqual({
            source: 'bundled_openapi',
            openapiVersion: '3.1.1',
            apiTitle: 'Modem API',
            apiVersion: '1.0.0',
            sha256: compactDigest,
        });
        expect(committed.provenance).toEqual({ ...bundledCatalog.provenance, source: 'local_file' });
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
            argv: ['modem', 'topics', 'archive', '<topicId>'],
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

    it.each([
        {
            name: 'companyId disappears',
            parameters: [{ name: 'personId', in: 'query', schema: { type: 'string' } }] satisfies readonly AgentOpenApiParameter[],
        },
        {
            name: 'companyId is duplicated',
            parameters: [
                { name: 'companyId', in: 'query', schema: { type: 'string' } },
                { name: 'companyId', in: 'query', schema: { type: 'string' } },
                { name: 'personId', in: 'query', schema: { type: 'string' } },
            ] satisfies readonly AgentOpenApiParameter[],
        },
        {
            name: 'companyId stops being a query parameter',
            parameters: [
                { name: 'companyId', in: 'header', schema: { type: 'string' } },
                { name: 'personId', in: 'query', schema: { type: 'string' } },
            ] satisfies readonly AgentOpenApiParameter[],
        },
    ])('fails catalog schema construction closed when $name', ({ parameters }) => {
        expect(() => createAgentQueryInputSchema('groups.list', parameters)).toThrow(
            expect.objectContaining({ code: 'CLI_CATALOG_INVALID', exitCode: 1 }),
        );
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

    it('carries schema-valid safe create examples', () => {
        const { definitions } = bundledCatalog;
        const companyExample = definitions.find(({ operationId }) => operationId === 'companies.createCompanies')?.examples[0]?.argv;
        const personExample = definitions.find(({ operationId }) => operationId === 'people.createPeople')?.examples[0]?.argv;
        expect(companyExample).toEqual(expect.arrayContaining(['{"companies":[{"domain":"acme.example","name":"Acme"}]}', '--dry-run']));
        expect(personExample).toEqual(
            expect.arrayContaining(['{"people":[{"displayName":"Ada Lovelace","primaryEmail":"ada@example.com"}]}', '--dry-run']),
        );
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
            'reuses the topic archive operation id for a contract the archive command cannot drive',
            (document) => {
                // No request body, so there is nothing for `archived` to travel in.
                document.paths['/topics/{topicId}/archive'] = { post: createTestSpecOperation('topics.archive', 'Archive a topic') };
            },
            {
                method: 'POST',
                path: '/topics/{topicId}/archive',
                operationId: 'topics.archive',
                command: 'topics archive',
                reason: 'built_in_command',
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

    it('keeps the hand-written archive shortcut name when the archive operation id carries another contract', () => {
        const derived = deriveTestCatalog(
            createEditedCatalogSpec((document) => {
                document.paths['/topics/{topicId}/archive'] = { post: createTestSpecOperation('topics.archive', 'Archive a topic') };
            }),
        );

        // The name is free for the shortcut the CLI registers over `topics update` instead.
        expect(derived.definitions.some(({ command }) => command === 'topics archive')).toBe(false);
        expect(derived.definitions.some(({ operationId }) => operationId === 'topics.update')).toBe(true);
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
