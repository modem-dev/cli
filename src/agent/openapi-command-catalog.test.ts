import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
    createAgentQueryInputSchema,
    deriveAgentCommandHelpSummary,
    getAgentCatalogProvenance,
    loadAgentCommandDefinitions,
    type AgentOpenApiParameter,
} from './openapi-command-catalog.ts';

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
const packageManifestSchema = z.object({ files: z.array(z.string()) });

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

        expect(topicViewParameter?.schema?.description).toBe('Select the topic data view.');
    });

    it('keeps the committed spec out of the published package now that resolution is remote', () => {
        const manifest = packageManifestSchema.parse(
            JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')),
        );

        expect(manifest.files).not.toContain('openapi');
    });

    it('reports the digest of the exact bytes its catalog was built from', () => {
        loadAgentCommandDefinitions();
        const digest = createHash('sha256').update(readFileSync(bundledOpenApiPath, 'utf8')).digest('hex');

        expect(getAgentCatalogProvenance().sha256).toBe(digest);
    });

    it('derives one uniquely named command for every public operation', () => {
        const definitions = loadAgentCommandDefinitions();
        const bundledOperationIds = readBundledOperationIds();
        expect(new Set(definitions.map(({ operationId }) => operationId)).size).toBe(definitions.length);
        expect(new Set(definitions.map(({ command }) => command)).size).toBe(definitions.length);
        expect(definitions.map(({ operationId }) => operationId)).toEqual(bundledOperationIds);
    });

    it('adds the groups list exactly-one selector constraint to the generated input schema', () => {
        const groupsList = loadAgentCommandDefinitions().find(({ operationId }) => operationId === 'groups.list');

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
        const identify = loadAgentCommandDefinitions().find(({ operationId }) => operationId === 'identities.identify');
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

    it('reports the exact adopted spec provenance and schema-valid safe create examples', () => {
        expect(getAgentCatalogProvenance()).toMatchObject({
            source: 'local_file',
            artifact: bundledOpenApiPath,
            openapi_version: '3.1.1',
            api_title: 'Modem API',
            api_version: '1.0.0',
            sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        });

        const definitions = loadAgentCommandDefinitions();
        const companyExample = definitions.find(({ operationId }) => operationId === 'companies.createCompanies')?.examples[0]?.argv;
        const personExample = definitions.find(({ operationId }) => operationId === 'people.createPeople')?.examples[0]?.argv;
        expect(companyExample).toEqual(expect.arrayContaining(['{"companies":[{"domain":"acme.example","name":"Acme"}]}', '--dry-run']));
        expect(personExample).toEqual(
            expect.arrayContaining(['{"people":[{"displayName":"Ada Lovelace","primaryEmail":"ada@example.com"}]}', '--dry-run']),
        );
    });
});
