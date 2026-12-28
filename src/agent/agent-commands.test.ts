import { z } from 'zod';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { createAuthenticatedTestCliIo, createTestCliIo, TEST_CLI_API_KEY, TEST_CLI_HOME, type TestCliIo } from '../core/test-cli-io.ts';
import { MAX_HTTP_RESPONSE_BODY_BYTES, type CliFetch } from '../http/http-transport.ts';
import { writeCliFailure } from '../output/cli-output.ts';
import { writeBoundedCliFailure } from '../output/command-output.ts';
import { createModemCliCommand } from '../program.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import {
    agentJsonObjectSchema as testAgentJsonObjectSchema,
    agentJsonValueSchema as testAgentJsonValueSchema,
} from './agent-command-invocation.ts';
import { addAllPagesResponseBytes } from './agent-commands.ts';
import { collectAgentOperationSemanticIssues } from './command-input-validation.ts';
import { adoptCommittedSpecForTest, createTestSpecOperation, testSpecOperationSchema, type TestSpecMutation } from './test-catalog.ts';

interface CapturedRequest {
    readonly url: string;
    readonly init?: RequestInit;
}

const testNextStepSchema = z.object({ action: z.string(), argv: z.array(z.string()) });

/** Parses emitted command JSON through the fields each test consumes. */
function parseTestJson<Output>(serialized: string, schema: z.ZodType<Output>): Output {
    return schema.parse(JSON.parse(serialized));
}

/** Parses a versioned success using the default agent JSON metadata contract. */
function parseTestSuccess<Data>(
    serialized: string,
    dataSchema: z.ZodType<Data>,
): { protocol_version: '1'; ok: true; data: Data; meta: z.output<typeof testAgentJsonObjectSchema> };
/** Parses a versioned success using a test-specific metadata contract. */
function parseTestSuccess<Data, Meta>(
    serialized: string,
    dataSchema: z.ZodType<Data>,
    metaSchema: z.ZodType<Meta>,
): { protocol_version: '1'; ok: true; data: Data; meta: Meta };
function parseTestSuccess(serialized: string, dataSchema: z.ZodType, metaSchema: z.ZodType = testAgentJsonObjectSchema) {
    return z
        .object({
            protocol_version: z.literal('1'),
            ok: z.literal(true),
            data: dataSchema,
            meta: metaSchema,
        })
        .parse(JSON.parse(serialized));
}

/** Returns a caught CLI exit after checking the runtime error class. */
function requireCliExit(cause: unknown): CliExit {
    if (cause instanceof CliExit) return cause;
    throw new Error('Expected command to throw CliExit', { cause });
}

/** Removes the dedicated archive operation, leaving the spec as it was before the API shipped that route. */
const removeTopicArchiveOperation: TestSpecMutation = (document) => {
    delete document.paths['/topics/{topicId}/archive'];
};

/** Restores the retired semantic-search inputs to the topic list, as an older cached or pinned spec still declares them. */
const declareTopicSemanticSearch: TestSpecMutation = (document) => {
    const topicsList = testSpecOperationSchema.parse(document.paths['/topics']?.get);
    const sortBySchema = z.looseObject({ name: z.literal('sortBy'), schema: z.looseObject({ enum: z.array(z.string()) }) });
    const parameters = (topicsList.parameters ?? []).map((parameter) => {
        const sortBy = sortBySchema.safeParse(parameter);
        if (!sortBy.success) return parameter;
        return { ...sortBy.data, schema: { ...sortBy.data.schema, enum: [...sortBy.data.schema.enum, 'similarity'] } };
    });
    document.paths['/topics'] = {
        get: {
            ...topicsList,
            parameters: [
                ...parameters,
                { in: 'query', name: 'embeddingSearch', schema: { type: 'string' } },
                { in: 'query', name: 'minSimilarity', schema: { type: 'number' } },
            ],
        },
    };
};

function getRecoveryArtifactPaths(io: TestCliIo): string[] {
    return [...io.files.keys()].filter((filePath) => filePath.includes('/modem/replay/'));
}

/** Creates the public command tree with the production mutation organization preflight. */
function createAgentTestCommand(io: TestCliIo, fetchImplementation: CliFetch) {
    const organizationAwareFetch: CliFetch = async (input, init) => {
        if (String(input) === 'https://api.modem.dev/v1/whoami') {
            return Response.json({ organization: { id: 'org-test', name: 'Test', slug: 'test' } });
        }
        return fetchImplementation(input, init);
    };
    const dependencies: CliCommandDependencies = { io, fetchImplementation: organizationAwareFetch };
    return createModemCliCommand(dependencies);
}

describe('Modem agent-first commands', () => {
    it('enforces one aggregate byte budget across all pagination pages', () => {
        expect(addAllPagesResponseBytes(40, 20, 64)).toBe(60);
        expect(() => addAllPagesResponseBytes(60, 5, 64)).toThrow(expect.objectContaining({ code: 'CLI_PAGINATION_RESPONSE_TOO_LARGE' }));
    });

    it('rejects an over-limit generated @file before authentication or fetch', async () => {
        const io = createTestCliIo({ files: { 'oversized.json': 'a'.repeat(MAX_REQUEST_INPUT_BYTES + 1) } });
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(command.parseAsync(['node', 'modem', 'topics', 'list', '--input', '@oversized.json'])).rejects.toMatchObject({
            code: 'CLI_REQUEST_INPUT_TOO_LARGE',
            exitCode: 3,
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('serializes schema-valid list primitives, arrays, and nested objects into query entries', async () => {
        const io = createAuthenticatedTestCliIo();
        let capturedRequest: CapturedRequest | undefined;
        const command = createAgentTestCommand(io, async (input, init) => {
            capturedRequest = { url: String(input), init };
            return Response.json({ data: [], totalCount: 0, page: 2, limit: 10 });
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'list',
            '--input',
            '{"search":"billing","page":2,"priorities":["high"],"dateRange":{"start":"2026-01-01T00:00:00Z","end":"2026-02-01T00:00:00Z"}}',
        ]);

        expect(capturedRequest).toBeDefined();
        const requestUrl = new URL(capturedRequest?.url ?? '');
        expect(requestUrl.searchParams.get('search')).toBe('billing');
        expect(requestUrl.searchParams.get('page')).toBe('2');
        expect(requestUrl.searchParams.get('priorities[0]')).toBe('high');
        expect(requestUrl.searchParams.get('dateRange[start]')).toBe('2026-01-01T00:00:00Z');
        expect(requestUrl.searchParams.get('dateRange[end]')).toBe('2026-02-01T00:00:00Z');
        expect(requestUrl.searchParams.has('priorities')).toBe(false);
        expect(requestUrl.searchParams.has('dateRange')).toBe(false);
        expect(capturedRequest?.init?.method).toBe('GET');
        expect(capturedRequest?.init?.body).toBeUndefined();
        expect(new Headers(capturedRequest?.init?.headers).get('Idempotency-Key')).toBeNull();
    });

    it('sends schema-validated update input with the caller-provided idempotency key', async () => {
        const io = createAuthenticatedTestCliIo({ files: { 'update.json': '{\n    "priority": "high"\n}' } });
        let capturedRequest: CapturedRequest | undefined;
        const command = createAgentTestCommand(io, async (input, init) => {
            capturedRequest = { url: String(input), init };
            return Response.json({ updated: true });
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '@update.json',
            '--idempotency-key',
            'agent-retry-1',
        ]);

        expect(capturedRequest?.url).toBe('https://api.modem.dev/v1/topics/11111111-1111-4111-8111-111111111111');
        expect(capturedRequest?.init?.method).toBe('PATCH');
        expect(capturedRequest?.init?.body).toBe('{"priority":"high"}');
        const headers = new Headers(capturedRequest?.init?.headers);
        expect(headers.get('Authorization')).toBe(`Bearer ${TEST_CLI_API_KEY}`);
        expect(headers.get('Content-Type')).toBe('application/json');
        expect(headers.get('Idempotency-Key')).toBe('agent-retry-1');
    });

    it('refuses a mutation before sending when a recovery step is bound to another organization', async () => {
        const io = createAuthenticatedTestCliIo();
        let mutationCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            mutationCalls += 1;
            return Response.json({ updated: true });
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--expected-org-id',
                'org-other',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_ORGANIZATION_MISMATCH' });
        expect(mutationCalls).toBe(0);
    });

    it('lists a compact resource index without authentication or fetch', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync(['node', 'modem', 'commands', 'list']);

        const rawOutput = io.stdout.join('');
        const index = parseTestSuccess(
            rawOutput,
            z.object({
                resources: z.array(z.object({ resource: z.string(), summary: z.string(), actions: z.array(z.string()) })),
            }),
            z.object({ schema_version: z.string() }),
        );
        expect(rawOutput).toBe(`${JSON.stringify(JSON.parse(rawOutput))}\n`);
        expect(fetchCalls).toBe(0);
        expect(index.meta.schema_version).toEqual(expect.any(String));
        // The OpenAPI SHA stays an internal build-verification detail, never normal discovery output.
        expect(index.meta).not.toHaveProperty('provenance');
        expect(index.data.resources).toContainEqual({
            resource: 'topics',
            summary: 'Work with Modem topics',
            actions: expect.arrayContaining(['list', 'update', 'get']),
        });
        // Single-operation root commands surface their own summary and expose no action names.
        expect(index.data.resources).toContainEqual({ resource: 'whoami', summary: 'Get current identity', actions: [] });
        // The compact index carries no per-command schemas, capabilities, or shortcut argv.
        expect(index.data).not.toHaveProperty('commands');
        expect(index.data).not.toHaveProperty('capabilities');
    });

    it('lists compact action-selection facts and shortcuts for one resource', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync(['node', 'modem', 'commands', 'list', 'topics']);

        const rawOutput = io.stdout.join('');
        const listing = parseTestSuccess(
            rawOutput,
            z.object({
                resource: z.literal('topics'),
                actions: z.array(
                    z.object({
                        action: z.string().nullable(),
                        command: z.string(),
                        summary: z.string(),
                        side_effect: z.enum(['none', 'mutation']),
                        capabilities: z.array(z.string()),
                    }),
                ),
                shortcuts: z.array(
                    z.object({
                        command: z.string(),
                        argv: z.array(z.string()),
                        canonical_operation_id: z.string().optional(),
                        client_side: z.boolean().optional(),
                    }),
                ),
            }),
            z.looseObject({ schema_version: z.string() }),
        );
        expect(rawOutput).toBe(`${JSON.stringify(JSON.parse(rawOutput))}\n`);
        expect(fetchCalls).toBe(0);
        // Level 2 carries only action-selection facts: action, summary, side-effect class, and capabilities.
        const updateAction = listing.data.actions.find(({ action }) => action === 'update');
        expect(updateAction).toMatchObject({ command: 'topics update', summary: 'Update topic', side_effect: 'mutation' });
        expect(updateAction?.capabilities).toEqual(expect.arrayContaining(['dry_run', 'idempotency']));
        // The dedicated archive operation is a generated action, and the one the unarchive shortcut runs through.
        expect(updateAction?.capabilities).not.toContain('archive_shortcuts');
        expect(listing.data.actions).toContainEqual({
            action: 'archive',
            command: 'topics archive',
            summary: 'Archive topic',
            side_effect: 'mutation',
            capabilities: expect.arrayContaining(['dry_run', 'idempotency', 'archive_shortcuts']),
        });
        expect(listing.data.actions).toContainEqual(
            expect.objectContaining({
                action: 'list',
                side_effect: 'none',
                capabilities: expect.arrayContaining(['jq', 'pagination', 'jsonl', 'dashboard_url']),
            }),
        );
        // Machine-readable topic shortcuts stay discoverable at level 2. `topics archive` is listed as an
        // action above, so it is not repeated as a shortcut.
        expect(listing.data.shortcuts).toEqual([
            { command: 'topics unarchive', argv: ['modem', 'topics', 'unarchive', '<topicId>'], canonical_operation_id: 'topics.archive' },
            { command: 'topics url', argv: ['modem', 'topics', 'url', '<topicId>', '--org', '<orgSlug>'], client_side: true },
        ]);
        // Nothing in the committed spec is left out, so the listing reports no excluded operations.
        expect(listing.meta).not.toHaveProperty('excluded_operations');
    });

    it('advertises both archive shortcuts over topics update for a catalog that predates the archive operation', async () => {
        adoptCommittedSpecForTest(removeTopicArchiveOperation);
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await command.parseAsync(['node', 'modem', 'commands', 'list', 'topics']);

        const listing = parseTestSuccess(
            io.stdout.join(''),
            z.object({
                actions: z.array(z.object({ action: z.string().nullable(), capabilities: z.array(z.string()) })),
                shortcuts: z.array(z.object({ command: z.string(), canonical_operation_id: z.string().optional() })),
            }),
        );
        expect(listing.data.actions.map(({ action }) => action)).not.toContain('archive');
        expect(listing.data.actions.find(({ action }) => action === 'update')?.capabilities).toContain('archive_shortcuts');
        expect(listing.data.shortcuts).toEqual([
            { command: 'topics archive', canonical_operation_id: 'topics.update' },
            { command: 'topics unarchive', canonical_operation_id: 'topics.update' },
            { command: 'topics url' },
        ]);
    });

    it('reports spec operations it could not expose in discovery metadata, scoped to the listed resource', async () => {
        adoptCommittedSpecForTest((document) => {
            document.paths['/topics/{topicId}/unarchive'] = { post: createTestSpecOperation('topics.unarchive', 'Restore a topic') };
        });
        const excludedOperation = {
            method: 'POST',
            path: '/topics/{topicId}/unarchive',
            operation_id: 'topics.unarchive',
            command: 'topics unarchive',
            reason: 'built_in_command',
        };
        const listMeta = async (arguments_: readonly string[]) => {
            const io = createTestCliIo();
            await createAgentTestCommand(io, async () => new Response()).parseAsync(['node', 'modem', 'commands', 'list', ...arguments_]);
            return parseTestSuccess(io.stdout.join(''), z.unknown()).meta;
        };

        // The colliding operation costs nothing else: discovery still works and names what it left out.
        expect(await listMeta([])).toMatchObject({ excluded_operations: [excludedOperation] });
        expect(await listMeta(['topics'])).toMatchObject({ excluded_operations: [excludedOperation] });
        expect(await listMeta(['people'])).not.toHaveProperty('excluded_operations');
    });

    it('omits the shortcuts key for a resource without shortcuts', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await command.parseAsync(['node', 'modem', 'commands', 'list', 'people']);

        const listing = parseTestSuccess(io.stdout.join(''), z.object({ resource: z.literal('people'), actions: z.array(z.unknown()) }));
        expect(listing.data).not.toHaveProperty('shortcuts');
    });

    it('describes the minimal input and output contract without authentication or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync(['node', 'modem', 'describe', 'topics', 'update']);

        const envelope = parseTestSuccess(
            io.stdout.join(''),
            z.object({
                command: z.literal('topics update'),
                summary: z.string(),
                path_parameters: z.array(z.object({ name: z.string(), schema: testAgentJsonValueSchema })),
                input_required: z.boolean(),
                input_schema: z.object({ properties: testAgentJsonObjectSchema, required: z.array(z.string()) }),
                output_schema: testAgentJsonValueSchema,
            }),
            z.object({ operation_id: z.string(), schema_version: z.string() }),
        );
        const description = envelope.data;
        expect(fetchCalls).toBe(0);
        expect(envelope.meta.operation_id).toBe('topics.update');
        expect(envelope.meta.schema_version).toEqual(expect.any(String));
        // Envelope metadata is operation id plus one schema version; the OpenAPI SHA stays internal.
        expect(envelope.meta).not.toHaveProperty('provenance');
        expect(description.summary).toBe('Update topic');
        expect(description.path_parameters).toEqual([expect.objectContaining({ name: 'topicId' })]);
        // A required body whose schema lists no required properties still reports input_required: true, so an
        // agent knows --input is mandatory even though no individual field is.
        expect(description.input_required).toBe(true);
        expect(description.input_schema.required).toEqual([]);
        expect(description.input_schema.properties).toHaveProperty('priority');
        expect(description.output_schema).toBeDefined();
        // A non-paginated command advertises no jsonl stream and drops examples, capabilities, and method/path.
        expect(description).not.toHaveProperty('jsonl');
        expect(description).not.toHaveProperty('examples');
        expect(description).not.toHaveProperty('capabilities');
        expect(description).not.toHaveProperty('method');
    });

    it('describes the archive command with the input it sends when none is given', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await command.parseAsync(['node', 'modem', 'describe', 'topics', 'archive']);

        const envelope = parseTestSuccess(
            io.stdout.join(''),
            z.object({
                command: z.literal('topics archive'),
                input_required: z.boolean(),
                input_default: testAgentJsonObjectSchema,
                input_schema: z.object({ properties: testAgentJsonObjectSchema, required: z.array(z.string()) }),
            }),
            z.object({ operation_id: z.string() }),
        );
        expect(envelope.meta.operation_id).toBe('topics.archive');
        // The spec requires a body with `archived`; the CLI supplies it, so `--input` itself is optional.
        expect(envelope.data.input_schema.required).toEqual(['archived']);
        expect(envelope.data.input_required).toBe(false);
        expect(envelope.data.input_default).toEqual({ archived: true });
    });

    it('describes JSONL as an implicit all-pages stream whose exit code proves completion', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await command.parseAsync(['node', 'modem', 'describe', 'topics', 'list']);

        const description = parseTestSuccess(
            io.stdout.join(''),
            z.object({
                jsonl: z.object({
                    argv: z.tuple([z.literal('--format'), z.literal('jsonl')]),
                    scope: z.literal('all_pages'),
                    stdout: z.literal('resource_records'),
                    partial_stdout_on_error: z.literal(true),
                    check_exit_code: z.literal(true),
                    incompatible_options: z.tuple([z.literal('--all'), z.literal('--page'), z.literal('--jq')]),
                    incompatible_input_fields: z.tuple([z.literal('page')]),
                }),
            }),
        ).data;
        expect(description.jsonl.scope).toBe('all_pages');
    });

    it('describes the groups list exactly-one input schema without authentication or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync(['node', 'modem', 'describe', 'groups', 'list']);

        const description = parseTestSuccess(
            io.stdout.join(''),
            z.object({
                command: z.literal('groups list'),
                input_schema: z.object({ oneOf: z.array(testAgentJsonObjectSchema) }),
            }),
            z.object({ operation_id: z.string() }),
        );
        expect(description.meta.operation_id).toBe('groups.list');
        expect(description.data.input_schema.oneOf).toEqual([
            { required: ['companyId'], not: { required: ['personId'] } },
            { required: ['personId'], not: { required: ['companyId'] } },
        ]);
        expect(fetchCalls).toBe(0);
    });

    it('requires an action when describing a multi-command resource', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(command.parseAsync(['node', 'modem', 'describe', 'topics'])).rejects.toMatchObject({
            code: 'CLI_COMMAND_ACTION_REQUIRED',
            safeDetails: { candidates: expect.arrayContaining(['topics list', 'topics update']) },
            nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', 'topics'] },
        } satisfies Partial<CliExit>);
    });

    it('routes an unknown describe resource back to the unfiltered command list', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(command.parseAsync(['node', 'modem', 'describe', 'artifact'])).rejects.toMatchObject({
            code: 'CLI_COMMAND_RESOURCE_UNKNOWN',
            safeDetails: { resources: expect.arrayContaining(['topics', 'companies']) },
            nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list'] },
        } satisfies Partial<CliExit>);
    });

    it('surfaces the identify help summary through both discovery levels and describe', async () => {
        const indexIo = createTestCliIo();
        await createAgentTestCommand(indexIo, async () => new Response()).parseAsync(['node', 'modem', 'commands', 'list']);
        const index = parseTestSuccess(
            indexIo.stdout.join(''),
            z.object({ resources: z.array(z.object({ resource: z.string(), summary: z.string(), actions: z.array(z.string()) })) }),
        ).data;
        // A single-operation root command leads the compact index with its own help summary and no actions.
        expect(index.resources).toContainEqual({
            resource: 'identify',
            summary: 'Link external records to people and companies',
            actions: [],
        });

        const describeIo = createTestCliIo();
        await createAgentTestCommand(describeIo, async () => new Response()).parseAsync(['node', 'modem', 'describe', 'identify']);
        const description = parseTestSuccess(describeIo.stdout.join(''), z.object({ command: z.string(), summary: z.string() })).data;
        expect(description.command).toBe('identify');
        expect(description.summary).toBe('Link external records to people and companies');
    });

    it('validates and renders a mutation dry-run without requiring auth or sending a request', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '{"priority":"high"}',
            '--dry-run',
            '--format',
            'json',
        ]);

        const serialized = io.stdout.join('');
        const plan = parseTestSuccess(
            serialized,
            z.object({
                dry_run: z.literal(true),
                sent: z.literal(false),
                tenant_binding: z.literal('unavailable'),
                concurrency_protection: z.literal('unavailable'),
                validation: z.object({ valid: z.literal(true), checks: z.array(z.string()) }),
            }),
            z.object({ operation_id: z.literal('topics.update') }),
        );
        expect(fetchCalls).toBe(0);
        expect(plan.data.validation.checks).toEqual(
            expect.arrayContaining([
                'path_shape',
                'input_shape',
                'catalog_schema',
                'semantic_constraints',
                'option_conflicts',
                'request_construction',
            ]),
        );
        // The receipt exposes no resolved input, resource IDs, headers, request body, or idempotency key.
        expect(plan.data).not.toHaveProperty('request');
        expect(serialized).not.toContain('idempotency-key');
        expect(serialized).not.toContain('11111111-1111-4111-8111-111111111111');
        expect(serialized).not.toContain('priority');
        expect(plan.data).not.toHaveProperty('next_steps');
        expect(plan).not.toHaveProperty('next_steps');
    });

    it('rejects invalid idempotency controls during a dry run instead of certifying them', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('dry-run must not fetch');
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--dry-run',
                '--idempotency-key',
                'valid-key',
                '--no-idempotency',
            ]),
        ).rejects.toThrow('--idempotency-key cannot be combined with --no-idempotency');
        expect(io.stdout.join('')).toBe('');
    });

    it('rejects an idempotency key that live Headers cannot represent', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('dry-run must not fetch');
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--idempotency-key',
                'caller-💥',
                '--dry-run',
            ]),
        ).rejects.toThrow('Idempotency key must be nonblank, contain only valid HTTP header bytes');
        expect(io.stdout.join('')).toBe('');
    });

    it('rejects --input-sha256 without optional generated input', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('invalid input controls must not fetch');
        });

        await expect(command.parseAsync(['node', 'modem', 'topics', 'list', '--input-sha256', 'a'.repeat(64)])).rejects.toMatchObject({
            code: 'CLI_INPUT_REQUIRED',
            exitCode: 3,
        });
        expect(io.stdout.join('')).toBe('');
    });

    it('passes the complete dry-run envelope to jq without request values', async () => {
        const transformed = '{"valid":true}\n';
        const io = createTestCliIo({ runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }) });
        const command = createAgentTestCommand(io, async () => {
            throw new Error('dry-run must not fetch');
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '{"priority":"high"}',
            '--dry-run',
            '--jq',
            '.data.validation',
        ]);

        expect(io.stdout.join('')).toBe(transformed);
        expect(io.commands[0]).toMatchObject({ command: 'jq', args: ['--', '.data.validation'] });
        const jqInput = io.commands[0]?.stdin ?? '';
        expect(JSON.parse(jqInput)).toMatchObject({ ok: true, data: { dry_run: true, validation: { valid: true } } });
        expect(jqInput).not.toContain('11111111-1111-4111-8111-111111111111');
        expect(jqInput).not.toContain('priority');
    });

    it('rejects JSONL for a generated mutation dry-run', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--dry-run',
                '--format',
                'jsonl',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_JSONL_REQUIRES_LIST', exitCode: 3 });
        expect(fetchCalls).toBe(0);
    });

    it('does not advertise or accept the removed --plan option', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());
        const updateCommand = command.commands
            .find((candidate) => candidate.name() === 'topics')
            ?.commands.find((candidate) => candidate.name() === 'update');

        expect(updateCommand?.helpInformation()).not.toContain('--plan');
        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--plan',
            ]),
        ).rejects.toThrow("unknown option '--plan'");
    });

    it('writes the dry-run receipt to --output-file and returns an artifact receipt', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            throw new Error('dry-run must not fetch');
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '{"priority":"high"}',
            '--dry-run',
            '--output-file',
            'dry.json',
            '--format',
            'json',
        ]);

        expect(fetchCalls).toBe(0);
        // The dry-run receipt follows normal output rules: written to the file, with a receipt on stdout.
        const receipt = parseTestSuccess(
            io.stdout.join(''),
            z.object({ artifact: z.object({ path: z.string(), automatic: z.boolean() }) }),
        );
        expect(receipt.data.artifact.automatic).toBe(false);
        const written = io.files.get(receipt.data.artifact.path);
        expect(written).toBeDefined();
        expect(JSON.parse(written ?? '{}')).toMatchObject({ ok: true, data: { dry_run: true, validation: { valid: true } } });
        // The externalized receipt still carries no request block or idempotency material.
        expect(written).not.toContain('idempotency-key');
        expect(written).not.toContain('"request"');
    });

    it('automatically externalizes an over-budget dry-run receipt without request data', async () => {
        const io = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '10' } });
        const command = createAgentTestCommand(io, async () => {
            throw new Error('dry-run must not fetch');
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '{"priority":"high"}',
            '--idempotency-key',
            'caller-key',
            '--dry-run',
            '--format',
            'json',
        ]);

        const receipt = parseTestSuccess(
            io.stdout.join(''),
            z.object({ artifact: z.object({ path: z.string(), automatic: z.literal(true) }) }),
        );
        const written = io.files.get(receipt.data.artifact.path);
        expect(written).toBeDefined();
        expect(JSON.parse(written ?? '{}')).toMatchObject({ ok: true, data: { dry_run: true, validation: { valid: true } } });
        for (const requestValue of ['11111111-1111-4111-8111-111111111111', 'priority', 'caller-key', '"request"']) {
            expect(written).not.toContain(requestValue);
        }
    });

    it.each([
        {
            name: 'empty company update',
            argv: ['companies', 'update', '123', '--input', '{}'],
            issueCode: 'empty_update',
        },
        {
            name: 'person bulk row with only its identifier',
            argv: ['people', 'bulk-update', '--input', '{"people":[{"personId":"123"}]}'],
            issueCode: 'empty_bulk_item',
        },
        {
            name: 'topic bulk update with only identifiers',
            argv: ['topics', 'bulk-update', '--input', '{"topicIds":["11111111-1111-4111-8111-111111111111"]}'],
            issueCode: 'empty_bulk_update',
        },
        {
            name: 'archive reason while unarchiving',
            argv: [
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"archived":false,"archivedReason":"duplicate"}',
            ],
            issueCode: 'archived_reason_requires_archive',
        },
        {
            name: 'empty identification',
            argv: ['identify', '--input', '{"identifications":[{}]}'],
            issueCode: 'empty_identification',
        },
        {
            name: 'identification with only empty company domains',
            argv: ['identify', '--input', '{"identifications":[{"company":{"domains":[]}}]}'],
            issueCode: 'empty_identification',
        },
        {
            name: 'identification with only empty person overwrite fields',
            argv: ['identify', '--input', '{"identifications":[{"person":{"overwrite":[]}}]}'],
            issueCode: 'empty_identification',
        },
        {
            name: 'duplicate merge sources',
            argv: ['companies', 'merge', '--input', '{"targetCompanyId":"1","sourceCompanyIds":["2","2"]}'],
            issueCode: 'duplicate_merge_source',
        },
        {
            name: 'merge target among its sources',
            argv: [
                'topics',
                'merge',
                '--input',
                '{"targetTopicId":"11111111-1111-4111-8111-111111111111","sourceTopicIds":["11111111-1111-4111-8111-111111111111"]}',
            ],
            issueCode: 'merge_target_overlap',
        },
        {
            name: 'unknown mutation field',
            argv: ['topics', 'update', '11111111-1111-4111-8111-111111111111', '--input', '{"priority":"high","priorty":"low"}'],
            issueCode: 'additionalProperties',
        },
        {
            name: 'malformed bulk structure',
            argv: ['people', 'bulk-update', '--input', '{"people":"not-an-array"}'],
            issueCode: 'type',
        },
        {
            name: 'group list selector with a malformed value',
            argv: ['groups', 'list', '--input', '{"companyId":"not-a-number"}'],
            issueCode: 'pattern',
        },
        {
            name: 'group list selector with an unknown field',
            argv: ['groups', 'list', '--input', '{"personId":"123","persnoId":"456"}'],
            issueCode: 'additionalProperties',
        },
    ])('rejects $name before authentication or fetch', async ({ argv, issueCode }) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(command.parseAsync(['node', 'modem', ...argv])).rejects.toMatchObject({
            code: 'CLI_INPUT_VALIDATION_FAILED',
            exitCode: 3,
            fieldIssues: expect.arrayContaining([expect.objectContaining({ path: expect.any(String), code: issueCode })]),
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it.each([
        {
            name: 'resource action',
            argv: ['companies', 'create', '--input', '[]'],
            describeArgv: ['modem', 'describe', 'companies', 'create'],
        },
        {
            name: 'root command',
            argv: ['identify', '--input', 'null'],
            describeArgv: ['modem', 'describe', 'identify'],
        },
    ])('points non-object JSON for a $name to its exact schema', async ({ argv, describeArgv }) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(command.parseAsync(['node', 'modem', ...argv])).rejects.toMatchObject({
            code: 'CLI_INPUT_OBJECT_REQUIRED',
            exitCode: 3,
            nextStep: { action: 'inspect_command_schema', argv: describeArgv },
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it.each([
        { name: 'neither group selector', input: '{}' },
        { name: 'both group selectors', input: '{"companyId":"123","personId":"456"}' },
    ])('rejects $name locally with a friendly exactly-one issue', async ({ input }) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(command.parseAsync(['node', 'modem', 'groups', 'list', '--input', input])).rejects.toMatchObject({
            code: 'CLI_INPUT_VALIDATION_FAILED',
            exitCode: 3,
            fieldIssues: [
                {
                    path: '/',
                    message: 'Exactly one of companyId or personId must be provided',
                    code: 'exactly_one',
                },
            ],
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it.each([
        { name: 'company selector', input: { companyId: '123' }, expectedQuery: { companyId: '123' } },
        { name: 'person selector', input: { personId: '456' }, expectedQuery: { personId: '456' } },
        {
            name: 'one selector with pagination',
            input: { companyId: '123', page: 2, limit: 10 },
            expectedQuery: { companyId: '123', page: '2', limit: '10' },
        },
    ])('executes groups list with $name', async ({ input, expectedQuery }) => {
        const io = createAuthenticatedTestCliIo();
        let capturedUrl: string | undefined;
        const command = createAgentTestCommand(io, async (requestInput) => {
            capturedUrl = String(requestInput);
            return Response.json({ data: [], totalCount: 0, page: 1, limit: 20 });
        });

        await command.parseAsync(['node', 'modem', 'groups', 'list', '--input', JSON.stringify(input)]);

        expect(capturedUrl).toBeDefined();
        const searchParams = new URL(capturedUrl ?? 'https://invalid.local').searchParams;
        expect(Object.fromEntries(searchParams)).toMatchObject(expectedQuery);
    });

    it.each([
        {
            resource: 'companies',
            input: {
                companies: [
                    { domain: 'duplicate.example', name: 'Duplicate Company' },
                    { domain: 'duplicate.example', name: 'Duplicate Company' },
                ],
            },
            duplicateIssue: {
                path: '/companies/1',
                message: 'Create entries must use a unique domain and name tuple; duplicates /companies/0',
                code: 'duplicate_create_identifier',
            },
        },
        {
            resource: 'people',
            input: {
                people: [{ displayName: 'Duplicate Person' }, { displayName: 'Duplicate Person' }],
            },
            duplicateIssue: {
                path: '/people/1',
                message: 'Create entries must use a unique displayName; duplicates /people/0',
                code: 'duplicate_create_identifier',
            },
        },
    ])('rejects duplicate $resource create identifiers before fetch', async ({ resource, input, duplicateIssue }) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(command.parseAsync(['node', 'modem', resource, 'create', '--input', JSON.stringify(input)])).rejects.toMatchObject({
            code: 'CLI_INPUT_VALIDATION_FAILED',
            exitCode: 3,
            fieldIssues: [duplicateIssue],
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it.each([
        ['companies.update', {}, 'empty_update'],
        ['people.bulkUpdate', { people: [{ personId: '123' }] }, 'empty_bulk_item'],
        ['topics.bulkUpdate', { topicIds: ['11111111-1111-4111-8111-111111111111'] }, 'empty_bulk_update'],
        ['topics.update', { archived: false, archivedReason: 'duplicate' }, 'archived_reason_requires_archive'],
        ['topics.archive', { archived: false, archivedReason: 'duplicate' }, 'archived_reason_requires_archive'],
        ['identities.identify', { identifications: [{}] }, 'empty_identification'],
        ['identities.identify', { identifications: [{ company: { domains: [] } }] }, 'empty_identification'],
        ['groups.list', {}, 'exactly_one'],
        ['groups.list', { companyId: '123', personId: '456' }, 'exactly_one'],
        ['companies.merge', { targetCompanyId: '1', sourceCompanyIds: ['2', '2'] }, 'duplicate_merge_source'],
        [
            'topics.merge',
            {
                targetTopicId: '11111111-1111-4111-8111-111111111111',
                sourceTopicIds: ['11111111-1111-4111-8111-111111111111'],
            },
            'merge_target_overlap',
        ],
    ])('keeps the %s semantic safety net independent of generated-schema strictness', (operationId, input, issueCode) => {
        expect(collectAgentOperationSemanticIssues(operationId, testAgentJsonObjectSchema.parse(input))).toEqual(
            expect.arrayContaining([expect.objectContaining({ code: issueCode })]),
        );
    });

    it.each([
        ['companies.createCompanies', { companies: [{ domain: 'same.example' }, { domain: 'same.example' }] }],
        ['people.createPeople', { people: [{ displayName: 123 }, { displayName: 123 }] }],
    ])('leaves invalid %s identifier fields to schema validation', (operationId, input) => {
        expect(collectAgentOperationSemanticIssues(operationId, testAgentJsonObjectSchema.parse(input))).not.toEqual(
            expect.arrayContaining([expect.objectContaining({ code: 'duplicate_create_identifier' })]),
        );
    });

    it('archives and unarchives through the dedicated archive operation', async () => {
        const dryRunIo = createTestCliIo();
        const dryRunCommand = createAgentTestCommand(dryRunIo, async () => {
            throw new Error('dry-run must not fetch');
        });
        const topicId = '11111111-1111-4111-8111-111111111111';

        await dryRunCommand.parseAsync([
            'node',
            'modem',
            'topics',
            'archive',
            topicId,
            '--reason',
            'duplicate',
            '--dry-run',
            '--format',
            'json',
        ]);

        const dryRunOut = dryRunIo.stdout.join('');
        const plan = parseTestSuccess(
            dryRunOut,
            z.object({ dry_run: z.literal(true), validation: z.object({ valid: z.literal(true) }) }),
            z.object({ operation_id: z.string() }),
        );
        expect(plan.meta.operation_id).toBe('topics.archive');
        // The archive command's resolved body, reason, and idempotency key never appear in the dry-run receipt.
        expect(plan.data).not.toHaveProperty('request');
        expect(dryRunOut).not.toContain('archivedReason');
        expect(dryRunOut).not.toContain('duplicate');
        expect(dryRunOut).not.toContain('idempotency-key');
        expect(plan.data).not.toHaveProperty('next_steps');

        const sendTopicCommand = async (arguments_: readonly string[]) => {
            const io = createAuthenticatedTestCliIo();
            let capturedRequest: CapturedRequest | undefined;
            const command = createAgentTestCommand(io, async (input, init) => {
                capturedRequest = { url: String(input), init };
                return Response.json({ topicId, archived: true, archivedAt: null, archivedByUserId: null, archivedReason: null });
            });
            await command.parseAsync(['node', 'modem', 'topics', ...arguments_, '--format', 'json']);
            return {
                method: capturedRequest?.init?.method,
                url: capturedRequest?.url,
                body: capturedRequest?.init?.body,
                idempotencyKey: new Headers(capturedRequest?.init?.headers).get('Idempotency-Key'),
                operationId: parseTestSuccess(io.stdout.join(''), z.unknown(), z.object({ operation_id: z.string() })).meta.operation_id,
            };
        };
        const archiveRequest = { method: 'POST', url: `https://api.modem.dev/v1/topics/${topicId}/archive`, operationId: 'topics.archive' };

        // A bare archive sends the body the spec requires; the caller never has to spell it out.
        expect(await sendTopicCommand(['archive', topicId])).toMatchObject({
            ...archiveRequest,
            body: '{"archived":true}',
            idempotencyKey: expect.any(String),
        });
        expect(await sendTopicCommand(['archive', topicId, '--reason', 'duplicate'])).toMatchObject({
            ...archiveRequest,
            body: '{"archived":true,"archivedReason":"duplicate"}',
        });
        // As a generated command it also takes the operation's exact input, restoring included.
        expect(await sendTopicCommand(['archive', topicId, '--input', '{"archived":false}'])).toMatchObject({
            ...archiveRequest,
            body: '{"archived":false}',
        });
        expect(await sendTopicCommand(['unarchive', topicId])).toMatchObject({
            ...archiveRequest,
            body: '{"archived":false}',
            idempotencyKey: expect.any(String),
        });
    });

    it('rejects an archive reason given both as --reason and inside --input', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'archive',
                '11111111-1111-4111-8111-111111111111',
                '--reason',
                'duplicate',
                '--input',
                '{"archived":true}',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_INPUT_CONFLICT', exitCode: 3 } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('points an unarchive retry at a command that accepts the preserved input', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('socket closed after upload');
        });
        const topicId = '11111111-1111-4111-8111-111111111111';

        let error: unknown;
        try {
            await command.parseAsync(['node', 'modem', 'topics', 'unarchive', topicId, '--format', 'json']);
        } catch (caught) {
            error = caught;
        }

        // `topics unarchive` takes no --input, so recovery runs through the archive command it is a shortcut over.
        const cliError = requireCliExit(error);
        expect(cliError).toMatchObject({ code: 'CLI_NETWORK_REQUEST_FAILED', nextStep: { action: 'retry_request' } });
        const retryArgv = cliError.nextStep?.argv ?? [];
        expect(retryArgv.slice(0, 4)).toEqual(['modem', 'topics', 'archive', topicId]);
        expect(retryArgv[retryArgv.indexOf('--input') + 1]).toMatch(/^@/u);
        expect(retryArgv[retryArgv.indexOf('--idempotency-key') + 1]).toBe(cliError.idempotencyKey);

        // The preserved argv is one the CLI itself accepts: replaying it reaches the same archive route.
        let replayedRequest: CapturedRequest | undefined;
        const replayCommand = createAgentTestCommand(io, async (input, init) => {
            replayedRequest = { url: String(input), init };
            return Response.json({ topicId, archived: false, archivedAt: null, archivedByUserId: null, archivedReason: null });
        });
        await replayCommand.parseAsync(['node', ...retryArgv]);
        expect(replayedRequest?.url).toBe(`https://api.modem.dev/v1/topics/${topicId}/archive`);
        expect(replayedRequest?.init?.body).toBe('{"archived":false}');
        expect(new Headers(replayedRequest?.init?.headers).get('Idempotency-Key')).toBe(cliError.idempotencyKey);
    });

    it('falls back to topics update for both archive shortcuts when the catalog predates the archive operation', async () => {
        adoptCommittedSpecForTest(removeTopicArchiveOperation);
        const topicId = '11111111-1111-4111-8111-111111111111';
        const sendTopicCommand = async (arguments_: readonly string[]) => {
            const io = createAuthenticatedTestCliIo();
            let capturedRequest: CapturedRequest | undefined;
            const command = createAgentTestCommand(io, async (input, init) => {
                capturedRequest = { url: String(input), init };
                return Response.json({ id: topicId, archivedAt: null });
            });
            await command.parseAsync(['node', 'modem', 'topics', ...arguments_, '--format', 'json']);
            return { method: capturedRequest?.init?.method, url: capturedRequest?.url, body: capturedRequest?.init?.body };
        };
        const updateRequest = { method: 'PATCH', url: `https://api.modem.dev/v1/topics/${topicId}` };

        expect(await sendTopicCommand(['archive', topicId, '--reason', 'duplicate'])).toEqual({
            ...updateRequest,
            body: '{"archived":true,"archivedReason":"duplicate"}',
        });
        expect(await sendTopicCommand(['unarchive', topicId])).toEqual({ ...updateRequest, body: '{"archived":false}' });
        // Over `topics update` the shortcut stays archive-only: it does not take arbitrary update input.
        await expect(sendTopicCommand(['archive', topicId, '--input', '{"priority":"high"}'])).rejects.toMatchObject({
            code: 'commander.unknownOption',
        });
    });

    it('validates positional path identifiers against their OpenAPI schemas before fetching', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        let capturedRequest: CapturedRequest | undefined;
        const command = createAgentTestCommand(io, async (input, init) => {
            fetchCalls += 1;
            capturedRequest = { url: String(input), init };
            return Response.json({ id: '11111111-1111-4111-8111-111111111111' });
        });

        await command.parseAsync(['node', 'modem', 'channels', 'get', '11111111-1111-4111-8111-111111111111']);
        expect(capturedRequest?.url).toBe('https://api.modem.dev/v1/channels/11111111-1111-4111-8111-111111111111');

        await expect(command.parseAsync(['node', 'modem', 'channels', 'get', 'not-a-uuid'])).rejects.toMatchObject({
            exitCode: 3,
            code: 'CLI_PATH_PARAMETER_VALIDATION_FAILED',
            fieldIssues: expect.arrayContaining([expect.objectContaining({ path: '/channelId', code: 'format' })]),
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(1);
    });

    it('does not materialize mutation recovery input before local path validation succeeds', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' } });
        const command = createAgentTestCommand(io, async () => {
            throw new Error('invalid dry-run must not fetch');
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                'not-a-uuid',
                '--input',
                '{"priority":"high"}',
                '--dry-run',
                '--json',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_PATH_PARAMETER_VALIDATION_FAILED' });
        expect(getRecoveryArtifactPaths(io)).toEqual([]);
    });

    it('rejects semantic search inputs with an unavailable-capability error before fetch', async () => {
        adoptCommittedSpecForTest(declareTopicSemanticSearch);
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        for (const input of ['{"embeddingSearch":"billing"}', '{"minSimilarity":0.9}', '{"sortBy":"similarity"}']) {
            await expect(command.parseAsync(['node', 'modem', 'topics', 'list', '--input', input])).rejects.toMatchObject({
                code: 'CLI_CAPABILITY_UNAVAILABLE',
                exitCode: 3,
                safeDetails: { capability: 'semantic_search' },
                nextStep: { action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'list'] },
            } satisfies Partial<CliExit>);
        }
        expect(fetchCalls).toBe(0);
    });

    it('rejects semantic search before authentication, not after it', async () => {
        adoptCommittedSpecForTest(declareTopicSemanticSearch);
        // No credential is stored, so reaching authentication first would surface CLI_AUTH_REQUIRED instead.
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(
            command.parseAsync(['node', 'modem', 'topics', 'list', '--input', '{"embeddingSearch":"billing"}']),
        ).rejects.toMatchObject({ code: 'CLI_CAPABILITY_UNAVAILABLE', exitCode: 3 } satisfies Partial<CliExit>);
    });

    it('leaves semantic-search fields on other operations to their own schema validation', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(
            command.parseAsync(['node', 'modem', 'companies', 'list', '--input', '{"embeddingSearch":"x"}']),
        ).rejects.toMatchObject({
            code: 'CLI_INPUT_VALIDATION_FAILED',
            exitCode: 3,
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('derives each paginated command page and limit help from its own bundled schema', () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        const readPaginationHelp = (resource: string): Record<string, string | undefined> => {
            const listCommand = command.commands
                .find((child) => child.name() === resource)
                ?.commands.find((child) => child.name() === 'list');
            const options = listCommand?.options ?? [];
            return Object.fromEntries(options.map((option) => [option.long, option.description]));
        };

        // The caps and defaults differ per operation, so shared constants cannot produce both of these.
        expect(readPaginationHelp('topics')).toMatchObject({
            '--page': 'page number for one-page reads (default 1, minimum 1)',
            '--limit': 'page size (default 10, minimum 1, max 100)',
        });
        expect(readPaginationHelp('companies')).toMatchObject({
            '--page': 'page number for one-page reads (default 1, minimum 1)',
            '--limit': 'page size (default 50, minimum 1, max 100)',
        });
    });

    it('reports one field issue per distinct validation problem', async () => {
        // An older spec declared each topic id as two identical uuid branches, so one bad id fails both.
        adoptCommittedSpecForTest((document) => {
            const uuidBranches = {
                anyOf: [
                    { format: 'uuid', type: 'string' },
                    { format: 'uuid', type: 'string' },
                ],
            };
            document.paths['/topics/merge'] = {
                post: {
                    ...createTestSpecOperation('topics.merge', 'Merge topics'),
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: { sourceTopicIds: { type: 'array', items: uuidBranches }, targetTopicId: uuidBranches },
                                    required: ['sourceTopicIds', 'targetTopicId'],
                                },
                            },
                        },
                    },
                },
            };
        });
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'topics',
                'merge',
                '--input',
                '{"targetTopicId":"11111111-1111-4111-8111-111111111111","sourceTopicIds":["not-a-uuid"]}',
            ]);
        } catch (caught) {
            error = caught;
        }

        // Both branches report the same format issue; the caller sees it once.
        expect(requireCliExit(error).fieldIssues).toEqual([
            { path: '/sourceTopicIds/0', message: 'must match format "uuid"', code: 'format' },
            { path: '/sourceTopicIds/0', message: 'must match a schema in anyOf', code: 'anyOf' },
        ]);
    });

    it('gives malformed JSON input an exact describe recovery command', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(
            command.parseAsync(['node', 'modem', 'topics', 'update', '11111111-1111-4111-8111-111111111111', '--input', '{not json']),
        ).rejects.toMatchObject({
            code: 'CLI_INPUT_JSON_INVALID',
            nextStep: { action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'update'] },
        } satisfies Partial<CliExit>);
    });

    it('rejects invalid nested query values locally with JSON Schema field issues', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'list',
                '--input',
                '{"dateRange":{"start":"not-a-date-time","end":"2026-02-01T00:00:00Z"}}',
            ]),
        ).rejects.toMatchObject({
            exitCode: 3,
            code: 'CLI_INPUT_VALIDATION_FAILED',
            fieldIssues: expect.arrayContaining([expect.objectContaining({ path: '/dateRange/start' })]),
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('enforces bundled email and URI formats before sending mutation input', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'people',
                'create',
                '--input',
                '{"people":[{"displayName":"Ada","primaryEmail":"not-an-email","avatarUrl":"relative/path"}]}',
            ]),
        ).rejects.toMatchObject({
            exitCode: 3,
            code: 'CLI_INPUT_VALIDATION_FAILED',
            fieldIssues: expect.arrayContaining([
                expect.objectContaining({ path: '/people/0/primaryEmail', code: 'format' }),
                expect.objectContaining({ path: '/people/0/avatarUrl', code: 'format' }),
            ]),
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('fetches every offset page and emits one combined envelope', async () => {
        const io = createAuthenticatedTestCliIo();
        const requestedPages: string[] = [];
        const command = createAgentTestCommand(io, async (input) => {
            const url = new URL(String(input));
            const page = url.searchParams.get('page') ?? '1';
            requestedPages.push(page);
            return Response.json(
                page === '1'
                    ? { data: [{ id: '1' }, { id: '2' }], totalCount: 3, page: 1, limit: 2 }
                    : { data: [{ id: '3' }], totalCount: 3, page: 2, limit: 2 },
            );
        });

        await command.parseAsync(['node', 'modem', 'topics', 'list', '--all', '--limit', '2', '--format', 'json']);

        expect(requestedPages).toEqual(['1', '2']);
        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: true,
            data: [{ id: '1' }, { id: '2' }, { id: '3' }],
            meta: {
                operation_id: 'topics.list',
                pagination: { total_count: 3, page: 1, limit: 2, pages_fetched: 2, complete: true },
                status: 200,
            },
        });
        expect(io.stderr.join('')).toBe('');
    });

    it('rejects a repeated page before duplicate rows can satisfy the total count', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () =>
            Response.json({ data: [{ id: '1' }, { id: '2' }], totalCount: 3, page: 1, limit: 2 }),
        );

        await expect(
            command.parseAsync(['node', 'modem', 'topics', 'list', '--all', '--limit', '2', '--format', 'json']),
        ).rejects.toMatchObject({ code: 'CLI_PAGINATION_NO_PROGRESS' } satisfies Partial<CliExit>);
        expect(io.stdout.join('')).toBe('');
    });

    it('includes completion and page counts in all-pages output receipts', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async (input) => {
            const page = new URL(String(input)).searchParams.get('page') ?? '1';
            return Response.json(
                page === '1'
                    ? { data: [{ id: '1' }, { id: '2' }], totalCount: 3, page: 1, limit: 2 }
                    : { data: [{ id: '3' }], totalCount: 3, page: 2, limit: 2 },
            );
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'list',
            '--all',
            '--limit',
            '2',
            '--output-file',
            'topics.json',
            '--format',
            'json',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            protocol_version: '1',
            ok: true,
            data: { artifact: { path: '/workspace/topics.json' } },
            meta: {
                operation_id: 'topics.list',
                item_count: 3,
                pagination: { total_count: 3, page: 1, limit: 2, pages_fetched: 2, complete: true },
                status: 200,
            },
        });
    });

    it('passes a complete paginated envelope to jq and emits jq stdout directly', async () => {
        const transformed = '{"id":"topic-1","title":"Billing"}\n{"id":"topic-2","title":"Auth"}\n';
        const io = createAuthenticatedTestCliIo({
            runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }),
        });
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                data: [
                    { id: 'topic-1', title: 'Billing', summary: 'Long summary', priority: 'high' },
                    { id: 'topic-2', title: 'Auth', summary: 'Another summary', priority: 'low' },
                ],
                totalCount: 12,
                page: 2,
                limit: 2,
                requestMarker: 'page-two',
            }),
        );

        await command.parseAsync(['node', 'modem', 'topics', 'list', '--page', '2', '--limit', '2', '--jq', '.data[] | {id, title}']);

        expect(io.stdout.join('')).toBe(transformed);
        expect(io.commands[0]).toMatchObject({ command: 'jq', args: ['--', '.data[] | {id, title}'] });
        expect(JSON.parse(io.commands[0]?.stdin ?? '{}')).toMatchObject({
            protocol_version: '1',
            ok: true,
            meta: { operation_id: 'topics.list', pagination: { total_count: 12, page: 2, limit: 2 }, status: 200 },
        });
    });

    it('projects a top-level object with jq and rejects the removed fields option before fetching', async () => {
        const io = createAuthenticatedTestCliIo({
            runCommand: () => ({ code: 0, stdout: '{"id":"123","name":"Acme"}\n', stderr: '' }),
        });
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return Response.json({ id: '123', name: 'Acme', logoUrl: 'https://example.com/logo.png' });
        });

        await command.parseAsync(['node', 'modem', 'companies', 'get', '123', '--jq', '.data | {id, name}']);
        expect(JSON.parse(io.stdout.join(''))).toEqual({ id: '123', name: 'Acme' });
        expect(fetchCalls).toBe(1);

        await expect(command.parseAsync(['node', 'modem', 'companies', 'get', '123', '--fields', 'id'])).rejects.toMatchObject({
            code: 'commander.unknownOption',
        });
        expect(fetchCalls).toBe(1);
    });

    it('marks bounded history responses as truncated and retries only up to the API maximum', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                history: [{ id: 'history-1', operation: 'UPDATE' }],
                merges: [],
                mergedInto: null,
                totalCount: 3,
            }),
        );

        await command.parseAsync(['node', 'modem', 'people', 'get-history', '123', '--format', 'json']);

        const payload = parseTestSuccess(
            io.stdout.join(''),
            z.object({
                history: z.array(testAgentJsonValueSchema),
                merges: z.array(testAgentJsonValueSchema),
                mergedInto: z.null(),
                totalCount: z.number(),
            }),
            z.object({
                operation_id: z.string(),
                status: z.number(),
                history: z.object({ truncated: z.literal(true), returned_count: z.number(), total_count: z.number() }),
            }),
        );
        expect(payload.data).toMatchObject({
            history: [{ id: 'history-1', operation: 'UPDATE' }],
        });
        expect(payload.meta.history).toEqual({ truncated: true, returned_count: 1, total_count: 3 });
        expect(payload).not.toHaveProperty('next_steps');

        const maxIo = createAuthenticatedTestCliIo();
        const maxCommand = createAgentTestCommand(maxIo, async () =>
            Response.json({
                history: [{ id: 'history-1' }],
                merges: [],
                mergedInto: null,
                totalCount: 100,
            }),
        );
        await maxCommand.parseAsync(['node', 'modem', 'people', 'get-history', '123', '--input', '{"limit":50}', '--format', 'json']);
        const maxPayload = parseTestSuccess(maxIo.stdout.join(''), testAgentJsonObjectSchema);
        expect(maxPayload.meta).toMatchObject({
            history: { truncated: true, returned_count: 1, total_count: 100 },
        });
        expect(maxPayload).not.toHaveProperty('next_steps');
    });

    it('streams every JSONL page without wrapping the page envelope', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async (input) => {
            const page = new URL(String(input)).searchParams.get('page') ?? '1';
            return Response.json(
                page === '1'
                    ? { data: [{ id: '1', name: 'One' }], totalCount: 2, page: 1, limit: 1 }
                    : { data: [{ id: '2', name: 'Two' }], totalCount: 2, page: 2, limit: 1 },
            );
        });

        await command.parseAsync(['node', 'modem', 'companies', 'list', '--limit', '1', '--format', 'jsonl']);

        expect(io.stdout.join('')).toBe('{"id":"1","name":"One"}\n{"id":"2","name":"Two"}\n');
    });

    it.each([
        { label: '--all', paginationArguments: ['--all'] },
        { label: '--page', paginationArguments: ['--page', '2'] },
        { label: 'page input', paginationArguments: ['--input', '{"page":2}'] },
    ])('rejects $label with JSONL before reading credentials or fetching', async ({ paginationArguments }) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(
            command.parseAsync(['node', 'modem', 'companies', 'list', ...paginationArguments, '--format', 'jsonl']),
        ).rejects.toMatchObject({ code: 'CLI_JSONL_PAGINATION_CONFLICT' } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('rejects jq with JSONL before reading credentials or fetching', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(
            command.parseAsync(['node', 'modem', 'companies', 'list', '--jq', '.data[]', '--format', 'jsonl']),
        ).rejects.toMatchObject({ code: 'CLI_JQ_JSONL_CONFLICT' } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('bypasses jq when the command itself fails', async () => {
        const io = createTestCliIo({
            runCommand: () => ({ code: 0, stdout: 'must not run', stderr: '' }),
        });
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(
            command.parseAsync(['node', 'modem', 'topics', 'update', 'not-a-uuid', '--input', '{"priority":"high"}', '--jq', '.data']),
        ).rejects.toMatchObject({ code: 'CLI_PATH_PARAMETER_VALIDATION_FAILED' } satisfies Partial<CliExit>);
        expect(io.commands).toEqual([]);
    });

    it('emits no stdout bytes for an empty JSONL result', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => Response.json({ data: [], totalCount: 0, page: 1, limit: 100 }));

        await command.parseAsync(['node', 'modem', 'companies', 'list', '--format', 'jsonl']);

        expect(io.stdout.join('')).toBe('');
        expect(io.stderr.join('')).toBe('');
    });

    it('never auto-spills JSONL when records exceed the inline output budget', async () => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '1' } });
        const command = createAgentTestCommand(io, async () =>
            Response.json({ data: [{ id: '1', name: 'One' }], totalCount: 1, page: 1, limit: 100 }),
        );

        await command.parseAsync(['node', 'modem', 'companies', 'list', '--format', 'jsonl']);

        expect(io.stdout.join('')).toBe('{"id":"1","name":"One"}\n');
        expect([...io.files.keys()].some((filePath) => filePath.includes('/artifacts/'))).toBe(false);
    });

    it('atomically writes explicit JSONL output and returns a JSON artifact receipt', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async (input) => {
            const page = new URL(String(input)).searchParams.get('page') ?? '1';
            return Response.json(
                page === '1'
                    ? { data: [{ id: '1' }], totalCount: 2, page: 1, limit: 1 }
                    : { data: [{ id: '2' }], totalCount: 2, page: 2, limit: 1 },
            );
        });

        await command.parseAsync([
            'node',
            'modem',
            'companies',
            'list',
            '--limit',
            '1',
            '--format',
            'jsonl',
            '--output-file',
            'companies.jsonl',
        ]);

        expect(io.files.get('/workspace/companies.jsonl')).toBe('{"id":"1"}\n{"id":"2"}\n');
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            protocol_version: '1',
            ok: true,
            data: { artifact: { path: '/workspace/companies.jsonl', format: 'jsonl', automatic: false } },
            meta: { operation_id: 'companies.list', item_count: 2 },
        });
        expect(io.stderr.join('')).toBe('');
    });

    it('does not create an explicit JSONL output file when a later page fails', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async (input) => {
            const page = new URL(String(input)).searchParams.get('page') ?? '1';
            return page === '1'
                ? Response.json({ data: [{ id: '1' }], totalCount: 2, page: 1, limit: 1 })
                : Response.json({ code: 'UPSTREAM_FAILED', message: 'Second page failed' }, { status: 503 });
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'companies',
                'list',
                '--limit',
                '1',
                '--format',
                'jsonl',
                '--output-file',
                'companies.jsonl',
            ]),
        ).rejects.toMatchObject({ code: 'UPSTREAM_FAILED' } satisfies Partial<CliExit>);
        expect(io.files.has('/workspace/companies.jsonl')).toBe(false);
        expect(io.stdout.join('')).toBe('');
    });

    it('makes streamed JSONL terminal-safe while preserving the U+009B value', async () => {
        const io = createAuthenticatedTestCliIo({ stdoutIsTTY: true });
        const command = createAgentTestCommand(io, async () =>
            Response.json({ data: [{ id: '1', name: '\u009B' }], totalCount: 1, page: 1, limit: 1 }),
        );

        await command.parseAsync(['node', 'modem', 'companies', 'list', '--limit', '1', '--format', 'jsonl']);

        const line = io.stdout.join('');
        expect(line).not.toContain('\u009B');
        expect(line).toContain('\\u009b');
        expect(JSON.parse(line)).toMatchObject({ name: '\u009B' });
    });

    it('streams every item when a page is shorter than limit, matching the non-streaming path exactly', async () => {
        // The API computes totalCount and the page rows in two unsynchronised queries, so a short first
        // page is real. Deriving progress from (page-1)*limit made all-pages output stop early for JSONL only.
        const pages = new Map([
            ['1', { data: [{ id: '1' }], totalCount: 4, page: 1, limit: 2 }],
            ['2', { data: [{ id: '2' }, { id: '3' }], totalCount: 4, page: 2, limit: 2 }],
            ['3', { data: [{ id: '4' }], totalCount: 4, page: 3, limit: 2 }],
        ]);
        const respond: CliFetch = async (input) => Response.json(pages.get(new URL(String(input)).searchParams.get('page') ?? '1'));

        const jsonLinesIo = createAuthenticatedTestCliIo();
        await createAgentTestCommand(jsonLinesIo, respond).parseAsync([
            'node',
            'modem',
            'companies',
            'list',
            '--limit',
            '2',
            '--format',
            'jsonl',
        ]);

        const jsonIo = createAuthenticatedTestCliIo();
        await createAgentTestCommand(jsonIo, respond).parseAsync([
            'node',
            'modem',
            'companies',
            'list',
            '--all',
            '--limit',
            '2',
            '--format',
            'json',
        ]);

        const streamed = jsonLinesIo.stdout
            .join('')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
        const collected = parseTestSuccess(jsonIo.stdout.join(''), z.array(testAgentJsonValueSchema)).data;
        expect(streamed).toEqual([{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }]);
        expect(streamed).toEqual(collected);
    });

    it('keeps a later JSONL pagination failure off stdout so it cannot be mistaken for an item', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async (input) => {
            const page = new URL(String(input)).searchParams.get('page') ?? '1';
            return page === '1'
                ? Response.json({ data: [{ id: '1' }], totalCount: 2, page: 1, limit: 1 })
                : Response.json({ code: 'UPSTREAM_FAILED', message: 'Second page failed' }, { status: 503 });
        });

        let error: unknown;
        try {
            await command.parseAsync(['node', 'modem', 'companies', 'list', '--limit', '1', '--format', 'jsonl']);
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(CliExit);
        writeCliFailure(io, requireCliExit(error), 'jsonl');

        expect(io.stdout.join('')).toBe('{"id":"1"}\n');
        const stderrFailure = parseTestJson(
            io.stderr.find((line) => line.startsWith('{')) ?? '{}',
            z.object({ ok: z.boolean(), error: z.object({ code: z.string() }) }),
        );
        expect(stderrFailure).toMatchObject({ ok: false, error: { code: 'UPSTREAM_FAILED' } });
    });

    it('retains partial batch results but omits retry without structured row retryability', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                results: [
                    { personId: '101', success: true, data: { id: '101', displayName: 'Updated' } },
                    { personId: '202', success: false, error: 'Person not found' },
                ],
            }),
        );

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'people',
                'bulk-update',
                '--input',
                '{"people":[{"personId":"101","isVip":true},{"personId":"202","displayName":"Missing"}]}',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_BATCH_PARTIAL_FAILURE',
            exitCode: 1,
            outputAlreadyWritten: false,
            nextStep: undefined,
        } satisfies Partial<CliExit>);

        // Exactly what the bootstrap does with a caught CliExit, so this asserts on emitted bytes.
        await writeBoundedCliFailure(io, requireCliExit(error));
        const payload = parseTestJson(
            io.stdout.join(''),
            z.object({
                protocol_version: z.literal('1'),
                ok: z.literal(false),
                error: z.object({
                    details: z.object({
                        batch: z.object({
                            results: z.array(testAgentJsonValueSchema),
                            summary: z.object({
                                outcome: z.literal('partial'),
                                requested_count: z.number(),
                                confirmed_success_count: z.number(),
                                confirmed_failure_count: z.number(),
                                unresolved_count: z.number(),
                                failed_identifiers: z.array(z.object({ index: z.number(), field: z.string(), value: z.string() })),
                            }),
                        }),
                    }),
                }),
            }),
        );
        expect(payload.error.details.batch.results).toHaveLength(2);
        expect(payload.error.details.batch.summary).toEqual({
            outcome: 'partial',
            requested_count: 2,
            confirmed_success_count: 1,
            confirmed_failure_count: 1,
            unresolved_count: 0,
            failed_identifiers: [{ index: 1, field: 'personId', value: '202' }],
        });
        expect(payload).not.toHaveProperty('next_steps');
        expect(getRecoveryArtifactPaths(io)).toEqual([]);
    });

    it('keeps an explicit success output path untouched when a batch partially fails', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                results: [
                    { personId: '101', success: true, data: { id: '101', displayName: 'Updated' } },
                    { personId: '202', success: false, error: 'Person not found' },
                ],
            }),
        );

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'people',
                'bulk-update',
                '--input',
                '{"people":[{"personId":"101","isVip":true},{"personId":"202","displayName":"Missing"}]}',
                '--output-file',
                'batch.json',
                '--format',
                'json',
            ]);
        } catch (caught) {
            error = caught;
        }
        expect(error).toMatchObject({ code: 'CLI_BATCH_PARTIAL_FAILURE', outputAlreadyWritten: false } satisfies Partial<CliExit>);
        writeCliFailure(io, requireCliExit(error), 'json');

        const failure = parseTestJson(
            io.stdout.join(''),
            z.object({
                ok: z.literal(false),
                error: z.object({
                    details: z.object({
                        batch: z.object({ summary: z.object({ confirmed_failure_count: z.number() }) }),
                    }),
                }),
            }),
        );
        expect(failure.error.details.batch.summary.confirmed_failure_count).toBe(1);
        expect(failure).not.toHaveProperty('next_steps');

        expect(io.files.has('/workspace/batch.json')).toBe(false);
    });

    it('summarizes a fully successful batch with a complete batch_summary in meta', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                results: [
                    { personId: '101', success: true, data: { id: '101' } },
                    { personId: '202', success: true, data: { id: '202' } },
                ],
            }),
        );

        await command.parseAsync([
            'node',
            'modem',
            'people',
            'bulk-update',
            '--input',
            '{"people":[{"personId":"101","isVip":true},{"personId":"202","isVip":false}]}',
            '--format',
            'json',
        ]);

        const envelope = parseTestSuccess(
            io.stdout.join(''),
            testAgentJsonValueSchema,
            z.object({
                operation_id: z.literal('people.bulkUpdate'),
                batch_summary: z.object({
                    outcome: z.literal('complete'),
                    requested_count: z.number(),
                    confirmed_success_count: z.number(),
                    confirmed_failure_count: z.number(),
                    unresolved_count: z.number(),
                }),
            }),
        );
        expect(envelope.meta.batch_summary).toEqual({
            outcome: 'complete',
            requested_count: 2,
            confirmed_success_count: 2,
            confirmed_failure_count: 0,
            unresolved_count: 0,
        });
        // A complete batch names no failed rows.
        expect(envelope.meta.batch_summary).not.toHaveProperty('failed_identifiers');
    });

    it('proves a result-less merge complete when the documented count covers every requested source', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => Response.json({ mergedCount: 2 }));

        await command.parseAsync([
            'node',
            'modem',
            'companies',
            'merge',
            '--input',
            '{"targetCompanyId":"100","sourceCompanyIds":["101","102"]}',
            '--format',
            'json',
        ]);

        const envelope = parseTestSuccess(
            io.stdout.join(''),
            testAgentJsonValueSchema,
            z.object({
                operation_id: z.literal('companies.merge'),
                batch_summary: z.object({
                    outcome: z.literal('complete'),
                    requested_count: z.number(),
                    confirmed_success_count: z.number(),
                    confirmed_failure_count: z.number(),
                    unresolved_count: z.number(),
                }),
            }),
        );
        expect(envelope.meta.batch_summary).toEqual({
            outcome: 'complete',
            requested_count: 2,
            confirmed_success_count: 2,
            confirmed_failure_count: 0,
            unresolved_count: 0,
        });
    });

    it.each([
        { name: 'a short count', body: { mergedCount: 1 }, reason: 'count_proof_mismatch', reported: { mergedCount: 1 } },
        { name: 'a long count', body: { mergedCount: 3 }, reason: 'count_proof_mismatch', reported: { mergedCount: 3 } },
        { name: 'a missing count', body: { merged: true }, reason: 'count_proof_absent', reported: undefined },
        { name: 'a non-integer count', body: { mergedCount: 1.5 }, reason: 'count_proof_absent', reported: { mergedCount: 1.5 } },
    ])('reports a result-less merge with $name as indeterminate', async ({ body, reason, reported }) => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => Response.json(body));

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'companies',
                'merge',
                '--input',
                '{"targetCompanyId":"100","sourceCompanyIds":["101","102"]}',
                '--format',
                'json',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
            safeDetails: expect.objectContaining({
                batch: expect.objectContaining({
                    summary: expect.objectContaining({
                        outcome: 'indeterminate',
                        requested_count: 2,
                        confirmed_success_count: 0,
                        confirmed_failure_count: 0,
                        unresolved_count: 2,
                    }),
                    binding_reason: reason,
                }),
            }),
        } satisfies Partial<CliExit>);
        // The safe server-reported count is preserved without ever being treated as proof of success.
        const details = z
            .object({ batch: z.object({ reported: z.record(z.string(), z.unknown()).optional() }) })
            .parse(requireCliExit(error).safeDetails);
        expect(details.batch.reported).toEqual(reported);
        expect(requireCliExit(error).nextStep).toBeUndefined();
    });

    it('proves a topic bulk update complete only when its documented count covers every requested topic', async () => {
        const requestedTopicIds = ['3f1a9f4c-9c1e-4f2a-8f77-2b0d5f1c1a01', '3f1a9f4c-9c1e-4f2a-8f77-2b0d5f1c1a02'];
        const input = JSON.stringify({ topicIds: requestedTopicIds, priority: 'high' });
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => Response.json({ updatedCount: 2, updatedTopicIds: requestedTopicIds }));

        await command.parseAsync(['node', 'modem', 'topics', 'bulk-update', '--input', input, '--format', 'json']);

        const envelope = parseTestSuccess(
            io.stdout.join(''),
            testAgentJsonValueSchema,
            z.object({ batch_summary: z.object({ outcome: z.literal('complete'), confirmed_success_count: z.number() }) }),
        );
        expect(envelope.meta.batch_summary.confirmed_success_count).toBe(2);

        const partialIo = createAuthenticatedTestCliIo();
        const partialCommand = createAgentTestCommand(partialIo, async () =>
            Response.json({ updatedCount: 1, updatedTopicIds: [requestedTopicIds[0]] }),
        );

        let error: unknown;
        try {
            await partialCommand.parseAsync(['node', 'modem', 'topics', 'bulk-update', '--input', input, '--format', 'json']);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
            safeDetails: expect.objectContaining({
                batch: expect.objectContaining({
                    summary: expect.objectContaining({ outcome: 'indeterminate', requested_count: 2, unresolved_count: 2 }),
                    binding_reason: 'count_proof_mismatch',
                    reported: { updatedCount: 1 },
                }),
            }),
        } satisfies Partial<CliExit>);
        expect(requireCliExit(error).nextStep).toBeUndefined();
    });

    it('automatically externalizes a partial-batch failure that exceeds the output budget', async () => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                results: [
                    { personId: '101', success: true },
                    { personId: '202', success: false, error: 'Person not found' },
                ],
            }),
        );

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'people',
                'bulk-update',
                '--input',
                '{"people":[{"personId":"101","isVip":true},{"personId":"202","displayName":"Missing"}]}',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        await writeBoundedCliFailure(io, requireCliExit(error));

        const failure = parseTestJson(
            io.stdout.join(''),
            z.object({
                ok: z.literal(false),
                error: z.object({ details: z.object({ artifact: z.object({ path: z.string(), automatic: z.literal(true) }) }) }),
            }),
        );
        expect(failure).not.toHaveProperty('next_steps');
        expect(io.files.has(failure.error.details.artifact.path)).toBe(true);
    });

    it('preserves an applied partial mutation and replay input when failure artifact creation fails', async () => {
        const baseIo = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
        const io = {
            ...baseIo,
            writeFile: async (filePath: string, contents: string, options?: { readonly mode?: number }) => {
                if (filePath.includes('/artifacts/')) throw new Error('artifact storage unavailable');
                await baseIo.writeFile(filePath, contents, options);
            },
        };
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                results: [
                    { personId: '101', success: true },
                    { personId: '202', success: false, error: 'Person not found' },
                ],
            }),
        );

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'people',
                'bulk-update',
                '--input',
                '{"people":[{"personId":"101","isVip":true},{"personId":"202","displayName":"Missing"}]}',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        const cliError = requireCliExit(error);

        expect(cliError).toMatchObject({
            code: 'CLI_OUTPUT_WRITE_FAILED',
            outputExternalizationOutcome: 'failed',
            safeDetails: expect.objectContaining({ request_outcome: 'applied' }),
            nextStep: expect.objectContaining({ action: 'replay_request' }),
        });
        expect(getRecoveryArtifactPaths(io)).toHaveLength(1);

        await writeBoundedCliFailure(io, cliError);
        const emittedFailure = parseTestJson(
            io.stdout.join(''),
            z.object({
                error: z.object({ code: z.literal('CLI_OUTPUT_WRITE_FAILED'), details: testAgentJsonObjectSchema }),
                next_steps: z.tuple([testNextStepSchema]),
            }),
        );
        expect(emittedFailure.error.details).toMatchObject({ request_outcome: 'applied' });
        expect(emittedFailure.next_steps[0].action).toBe('replay_request');
    });

    it.each([
        {
            resource: 'companies',
            input: {
                targetCompanyId: '100',
                sourceCompanyIds: ['101', '102', '103'],
            },
            results: [
                { companyId: '101', success: true },
                { companyId: '102', success: false, error: 'Company not found' },
                { companyId: '103', success: false, error: 'Company is already merged' },
            ],
            expectedIdentifiers: [
                { index: 1, field: 'companyId', value: '102' },
                { index: 2, field: 'companyId', value: '103' },
            ],
        },
        {
            resource: 'people',
            input: {
                targetPersonId: '200',
                sourcePersonIds: ['201', '202'],
            },
            results: [
                { personId: '201', success: true },
                { personId: '202', success: false, error: 'Person not found' },
            ],
            expectedIdentifiers: [{ index: 1, field: 'personId', value: '202' }],
        },
    ])(
        'retains failed $resource merge details without inventing retryability',
        async ({ resource, input, results, expectedIdentifiers }) => {
            const io = createAuthenticatedTestCliIo();
            const command = createAgentTestCommand(io, async () => Response.json({ mergedCount: 1, results }));

            let error: unknown;
            try {
                await command.parseAsync(['node', 'modem', resource, 'merge', '--input', JSON.stringify(input), '--format', 'json']);
            } catch (caught) {
                error = caught;
            }

            expect(error).toMatchObject({
                code: 'CLI_BATCH_PARTIAL_FAILURE',
                exitCode: 1,
                nextStep: undefined,
            } satisfies Partial<CliExit>);
            writeCliFailure(io, requireCliExit(error), 'json');
            const payload = parseTestJson(
                io.stdout.join(''),
                z.object({
                    error: z.object({
                        details: z.object({
                            batch: z.object({
                                results: z.array(testAgentJsonValueSchema),
                                summary: z.object({
                                    outcome: z.literal('partial'),
                                    failed_identifiers: z.array(testAgentJsonValueSchema),
                                }),
                                reported: z.object({ mergedCount: z.number() }),
                            }),
                        }),
                    }),
                }),
            );
            expect(payload.error.details.batch.results).toEqual(results);
            expect(payload.error.details.batch.summary.failed_identifiers).toEqual(expectedIdentifiers);
            // Safe server-reported aggregate counts are preserved under batch.reported.
            expect(payload.error.details.batch.reported.mergedCount).toBe(1);

            expect(payload).not.toHaveProperty('next_steps');
        },
    );

    it('retains an automatic idempotency key and exact replay argv after an ambiguous mutation failure', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('socket closed after upload');
        });

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--format',
                'json',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_NETWORK_REQUEST_FAILED',
            retryable: true,
            idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
            nextStep: expect.objectContaining({ action: 'retry_request' }),
        } satisfies Partial<CliExit>);
        const cliError = requireCliExit(error);
        const retryArgv = cliError.nextStep?.argv ?? [];
        expect(retryArgv.slice(0, 4)).toEqual(['modem', 'topics', 'update', '11111111-1111-4111-8111-111111111111']);
        expect(retryArgv[retryArgv.indexOf('--idempotency-key') + 1]).toBe(cliError.idempotencyKey);
        expect(retryArgv[retryArgv.indexOf('--input') + 1]).toMatch(/^@/u);
        expect(retryArgv).toContain('--input-sha256');
        expect(retryArgv[retryArgv.indexOf('--expected-org-id') + 1]).toBe('org-test');
        expect(JSON.stringify(retryArgv)).not.toContain('{"priority":"high"}');
        expect(getRecoveryArtifactPaths(io)).toHaveLength(1);
    });

    it.each([
        {
            name: 'an unauthorized response',
            failure: 'unauthorized',
            extraArguments: [],
            code: 'CLI_AUTH_REQUIRED',
            nextAction: 'authenticate',
        },
        {
            name: 'a non-idempotent transport failure',
            failure: 'transport',
            extraArguments: ['--no-idempotency'],
            code: 'CLI_NETWORK_REQUEST_FAILED',
            nextAction: undefined,
        },
    ])('removes unreferenced recovery input after $name', async ({ failure, extraArguments, code, nextAction }) => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            if (failure === 'unauthorized') {
                return Response.json({ code: 'UNAUTHORIZED', message: 'Invalid credential' }, { status: 401 });
            }
            throw new Error('connection closed');
        });

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                ...extraArguments,
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({ code });
        expect(requireCliExit(error).nextStep?.action).toBe(nextAction);
        expect(getRecoveryArtifactPaths(io)).toEqual([]);
    });

    it('provides one exact retry step for a generated read without caller-supplied input', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('read connection closed');
        });

        const error = await command.parseAsync(['node', 'modem', 'companies', 'get', '101', '--format', 'json']).then(
            () => undefined,
            (cause: unknown) => cause,
        );

        expect(error).toMatchObject({
            code: 'CLI_NETWORK_REQUEST_FAILED',
            retryable: true,
            nextStep: {
                action: 'retry_request',
                argv: ['modem', 'companies', 'get', '101', '--format', 'json'],
            },
        } satisfies Partial<CliExit>);
    });

    it('omits generated-read retry for a non-retryable transport failure', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response(new Uint8Array(MAX_HTTP_RESPONSE_BODY_BYTES + 1)));

        const error = await command.parseAsync(['node', 'modem', 'companies', 'get', '101', '--format', 'json']).then(
            () => undefined,
            (cause: unknown) => cause,
        );

        expect(error).toMatchObject({ code: 'CLI_HTTP_RESPONSE_TOO_LARGE', retryable: undefined, nextStep: undefined });
    });

    it('omits generated-read retry when it would expose caller-supplied input', async () => {
        const privateSearch = 'private customer search';
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('read connection closed');
        });

        const error = await command
            .parseAsync(['node', 'modem', 'topics', 'list', '--input', JSON.stringify({ search: privateSearch }), '--format', 'json'])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({ code: 'CLI_NETWORK_REQUEST_FAILED', retryable: true, nextStep: undefined });
        expect(JSON.stringify(error)).not.toContain(privateSearch);
    });

    it.each([
        ['an all-pages request', ['topics', 'list', '--all', '--format', 'json']],
        ['a JSONL stream', ['topics', 'list', '--format', 'jsonl']],
        ['a jq projection', ['companies', 'get', '101', '--jq', '.data.id']],
    ])('omits generated-read retry when %s cannot be reconstructed exactly', async (_name, arguments_) => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => {
            throw new Error('read connection closed');
        });

        const error = await command.parseAsync(['node', 'modem', ...arguments_]).then(
            () => undefined,
            (cause: unknown) => cause,
        );

        expect(error).toMatchObject({ code: 'CLI_NETWORK_REQUEST_FAILED', retryable: true, nextStep: undefined });
    });

    it('rejects the removed compact and input-only description modes and still projects with jq', async () => {
        const compactIo = createTestCliIo();
        await expect(
            createAgentTestCommand(compactIo, async () => new Response()).parseAsync([
                'node',
                'modem',
                'describe',
                'topics',
                'update',
                '--compact',
            ]),
        ).rejects.toMatchObject({ code: 'commander.unknownOption' });
        expect(compactIo.stdout.join('')).toBe('');

        const inputOnlyIo = createTestCliIo();
        await expect(
            createAgentTestCommand(inputOnlyIo, async () => new Response()).parseAsync([
                'node',
                'modem',
                'describe',
                'topics',
                'update',
                '--input-only',
            ]),
        ).rejects.toMatchObject({ code: 'commander.unknownOption' });
        expect(inputOnlyIo.stdout.join('')).toBe('');

        // The shared --jq projection is the single way to narrow a description to part of its contract.
        const jqIo = createTestCliIo({
            runCommand: () => ({ code: 0, stdout: '{"command":"topics update"}\n', stderr: '' }),
        });
        await createAgentTestCommand(jqIo, async () => new Response()).parseAsync([
            'node',
            'modem',
            'describe',
            'topics',
            'update',
            '--jq',
            '.data | {command}',
        ]);
        expect(JSON.parse(jqIo.stdout.join(''))).toEqual({ command: 'topics update' });
        expect(jqIo.commands[0]?.stdin).toContain('"input_schema"');
    });

    it('writes explicit output files and returns a compact integrity receipt', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => Response.json({ data: [{ id: '1' }], totalCount: 1, page: 1, limit: 50 }));

        await command.parseAsync(['node', 'modem', 'people', 'list', '--output-file', 'people.json', '--format', 'json']);

        const receipt = parseTestSuccess(
            io.stdout.join(''),
            z.object({
                artifact: z.object({ path: z.string(), sha256: z.string() }),
            }),
            z.object({
                operation_id: z.string(),
                status: z.number(),
                item_count: z.number(),
                pagination: z.object({
                    total_count: z.number(),
                    page: z.number(),
                    limit: z.number(),
                    pages_fetched: z.number(),
                    complete: z.boolean(),
                }),
            }),
        );
        expect(receipt.data.artifact.path).toBe('/workspace/people.json');
        expect(receipt.meta).toMatchObject({
            item_count: 1,
            pagination: { total_count: 1, page: 1, limit: 50, pages_fetched: 1, complete: true },
        });
        expect(receipt.data.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(receipt).not.toHaveProperty('next_steps');
        expect(io.files.get('/workspace/people.json')).toContain('"protocol_version":"1"');
    });

    it('refuses an existing output file before a mutation is sent', async () => {
        const io = createAuthenticatedTestCliIo({ files: { 'update.json': '{}' } });
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return Response.json({ updated: true });
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--output-file',
                'update.json',
                '--format',
                'json',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_OUTPUT_EXISTS', exitCode: 3 } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
        expect(io.files.get('/workspace/update.json')).toBe('{}');
    });

    it('refuses a symlinked output file before a mutation is sent', async () => {
        const io = createAuthenticatedTestCliIo();
        io.links.set('/workspace/update.json', '/etc/passwd');
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return Response.json({ updated: true });
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--output-file',
                'update.json',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_OUTPUT_SYMLINK_REJECTED', exitCode: 3 } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('refuses an invalid output budget before a mutation is sent', async () => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: 'not-a-number' } });
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return Response.json({ updated: true });
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_OUTPUT_BUDGET_INVALID', exitCode: 3 } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('reports an applied mutation and its private reusable key when the output write still fails', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            // The destination appears between the pre-flight refusal and the write the mutation earns.
            io.files.set('/workspace/update.json', 'taken');
            return Response.json({ id: '11111111-1111-4111-8111-111111111111', priority: 'high' });
        });

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--idempotency-key',
                'agent-retry-1',
                '--output-file',
                'update.json',
                '--format',
                'json',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(fetchCalls).toBe(1);
        expect(error).toBeInstanceOf(CliExit);
        expect(error).toMatchObject({
            code: 'CLI_OUTPUT_EXISTS',
            idempotencyKey: 'agent-retry-1',
            outputAlreadyWritten: false,
        } satisfies Partial<CliExit>);

        writeCliFailure(io, requireCliExit(error), 'json');
        const failure = parseTestJson(
            io.stdout.join(''),
            z.object({
                error: z.object({
                    code: z.string(),
                    details: testAgentJsonObjectSchema,
                }),
                next_steps: z.tuple([testNextStepSchema]),
            }),
        );
        expect(failure.error.details).toMatchObject({
            path: '/workspace/update.json',
            request_outcome: 'applied',
            request_status: 200,
            idempotency_key: 'agent-retry-1',
        });
        const replayStep = failure.next_steps[0];
        expect(replayStep?.action).toBe('replay_request');
        expect(replayStep?.argv).toEqual(expect.arrayContaining(['--idempotency-key', 'agent-retry-1']));
        expect(replayStep?.argv).not.toContain('--output-file');
        expect(io.files.get('/workspace/update.json')).toBe('taken');
    });

    it('retains applied mutation recovery when output and artifact writes share one error code', async () => {
        const baseIo = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
        const io = {
            ...baseIo,
            writeFile: async (filePath: string, contents: string, options?: { readonly mode?: number }) => {
                if (filePath === '/workspace/update.json' || filePath.includes('/artifacts/')) {
                    throw new Error('output storage unavailable');
                }
                await baseIo.writeFile(filePath, contents, options);
            },
        };
        const command = createAgentTestCommand(io, async () =>
            Response.json({ id: '11111111-1111-4111-8111-111111111111', priority: 'high' }),
        );

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--idempotency-key',
                'same-code-key',
                '--output-file',
                'update.json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        const cliError = requireCliExit(error);

        expect(cliError).toMatchObject({
            code: 'CLI_OUTPUT_WRITE_FAILED',
            idempotencyKey: 'same-code-key',
            outputExternalizationOutcome: 'failed',
            safeDetails: expect.objectContaining({ request_outcome: 'applied', idempotency_key: 'same-code-key' }),
            nextStep: expect.objectContaining({ action: 'replay_request' }),
        });
        expect(getRecoveryArtifactPaths(io)).toHaveLength(1);

        await writeBoundedCliFailure(io, cliError);
        const emittedFailure = parseTestJson(
            io.stdout.join(''),
            z.object({
                error: z.object({ code: z.literal('CLI_OUTPUT_WRITE_FAILED'), details: testAgentJsonObjectSchema }),
                next_steps: z.tuple([testNextStepSchema]),
            }),
        );
        expect(emittedFailure.error.details).toMatchObject({ request_outcome: 'applied', idempotency_key: 'same-code-key' });
        expect(emittedFailure.next_steps[0].argv).toContain('same-code-key');
    });

    it('reports an applied mutation when jq fails without copying the expression into recovery argv', async () => {
        const expression = 'error("private-projection")';
        const io = createAuthenticatedTestCliIo({
            runCommand: () => ({ code: 5, stdout: '', stderr: 'private response reflection' }),
        });
        const command = createAgentTestCommand(io, async () =>
            Response.json({ id: '11111111-1111-4111-8111-111111111111', priority: 'high' }),
        );

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--idempotency-key',
                'jq-applied-key',
                '--jq',
                expression,
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({
            code: 'CLI_JQ_FAILED',
            idempotencyKey: 'jq-applied-key',
            // jq stderr may only reflect the caller's expression and the response the caller was
            // already owed on stdout, so the excerpt surfaces beside the applied-outcome facts.
            safeDetails: expect.objectContaining({ request_outcome: 'applied', jq_stderr: 'private response reflection' }),
        });
        expect(JSON.stringify(requireCliExit(error).nextStep)).not.toContain(expression);
    });

    it('moves over-budget JSON into a deterministic cache artifact', async () => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '10' } });
        const command = createAgentTestCommand(io, async () => Response.json({ id: 'company-1', description: 'long output' }));

        await command.parseAsync(['node', 'modem', 'companies', 'get', '101', '--format', 'json']);

        const receipt = parseTestSuccess(
            io.stdout.join(''),
            z.object({ artifact: z.object({ path: z.string(), automatic: z.boolean(), byte_count: z.number() }) }),
        );
        expect(receipt.data.artifact.automatic).toBe(true);
        expect(receipt.data.artifact.path).toMatch(/^\/home\/test\/\.cache\/modem\/artifacts\/[a-f0-9]{64}\.json$/);
        expect(receipt.data.artifact.byte_count).toBeGreaterThan(10);
        expect(io.files.get(receipt.data.artifact.path)).toBe(
            '{"protocol_version":"1","ok":true,"data":{"id":"company-1","description":"long output"},"meta":{"operation_id":"companies.get","status":200}}',
        );
    });

    it('rejects ambiguous page controls before fetching', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await expect(command.parseAsync(['node', 'modem', 'topics', 'list', '--page', '2', '--input', '{"page":3}'])).rejects.toMatchObject(
            { code: 'CLI_PAGINATION_CONFLICT' } satisfies Partial<CliExit>,
        );
        expect(fetchCalls).toBe(0);
    });

    it.each([
        ['non-JSON', 'private response text', 'text/plain'],
        ['malformed JSON', '{"private":', 'application/json'],
        ['empty JSON', '', 'application/json'],
    ])('rejects a generated 2xx %s response without bypassing protected output', async (_name, body, contentType) => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '8' } });
        const command = createAgentTestCommand(
            io,
            async () => new Response(body === '' ? null : body, { status: 200, headers: { 'Content-Type': contentType } }),
        );

        await expect(
            command.parseAsync(['node', 'modem', 'companies', 'get', '101', '--output-file', 'response.json', '--format', 'json']),
        ).rejects.toMatchObject({ code: 'CLI_RESPONSE_INVALID', exitCode: 1 } satisfies Partial<CliExit>);
        expect(io.stdout.join('')).toBe('');
        expect(io.files.has('/workspace/response.json')).toBe(false);
    });

    it('classifies a malformed 2xx mutation response as applied and retains the original replay key', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(
            io,
            async () => new Response('{"credential":"must-not-escape"', { headers: { 'Content-Type': 'application/json' } }),
        );

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                '{"priority":"high"}',
                '--idempotency-key',
                'malformed-response-key',
                '--format',
                'json',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_RESPONSE_INVALID',
            idempotencyKey: 'malformed-response-key',
            safeDetails: expect.objectContaining({
                request_outcome: 'applied',
                request_status: 200,
                idempotency_key: 'malformed-response-key',
                body_omitted: true,
            }),
        } satisfies Partial<CliExit>);
        const cliError = requireCliExit(error);
        expect(cliError.nextStep).toMatchObject({
            action: 'replay_request',
            argv: expect.arrayContaining(['--idempotency-key', 'malformed-response-key']),
        });
        expect(JSON.stringify(cliError.safeDetails)).not.toContain('must-not-escape');
    });

    it.each([
        {
            name: 'short result array',
            results: [{ personId: '101', success: true }],
            reason: 'result_cardinality_mismatch',
        },
        {
            name: 'reordered result identifiers',
            results: [
                { personId: '202', success: false },
                { personId: '101', success: true },
            ],
            reason: 'result_identifier_mismatch',
        },
    ])('suppresses failed-subset recovery for a $name', async ({ results, reason }) => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => Response.json({ results }));

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'people',
                'bulk-update',
                '--input',
                '{"people":[{"personId":"101","isVip":true},{"personId":"202","displayName":"Missing"}]}',
                '--idempotency-key',
                'batch-binding-key',
                '--format',
                'json',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
            idempotencyKey: 'batch-binding-key',
            safeDetails: expect.objectContaining({
                request_outcome: 'applied',
                idempotency_key: 'batch-binding-key',
                batch: expect.objectContaining({
                    summary: expect.objectContaining({ outcome: 'indeterminate' }),
                    binding_reason: reason,
                }),
            }),
        } satisfies Partial<CliExit>);
        const cliError = requireCliExit(error);
        expect(cliError.nextStep).toBeUndefined();
        expect(getRecoveryArtifactPaths(io)).toEqual([]);
        expect(io.stdout.join('')).toBe('');
    });

    it('suppresses merge subset recovery when a returned source identifier was not in the request', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () =>
            Response.json({
                mergedCount: 1,
                results: [
                    { companyId: '101', success: true },
                    { companyId: '999', success: false },
                ],
            }),
        );

        let error: unknown;
        try {
            await command.parseAsync([
                'node',
                'modem',
                'companies',
                'merge',
                '--input',
                '{"targetCompanyId":"100","sourceCompanyIds":["101","102"]}',
                '--idempotency-key',
                'merge-binding-key',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
            safeDetails: expect.objectContaining({
                request_outcome: 'applied',
                batch: expect.objectContaining({
                    // Merge sources are counted even when the result envelope cannot be bound.
                    summary: expect.objectContaining({
                        outcome: 'indeterminate',
                        requested_count: 2,
                        unresolved_count: 2,
                        confirmed_success_count: 0,
                        confirmed_failure_count: 0,
                    }),
                    binding_reason: 'merge_result_identifier_mismatch',
                }),
            }),
        } satisfies Partial<CliExit>);
        expect(requireCliExit(error).nextStep).toBeUndefined();
        expect(getRecoveryArtifactPaths(io)).toEqual([]);
    });

    it('rejects the removed description fields option', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(
            command.parseAsync(['node', 'modem', 'describe', 'topics', 'update', '--fields', 'constructor']),
        ).rejects.toMatchObject({
            code: 'commander.unknownOption',
        });
        expect(io.stdout.join('')).toBe('');
    });

    it('keeps the generated command catalog complete against the bundled OpenAPI artifact', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());
        await command.parseAsync(['node', 'modem', 'commands', 'list']);

        const index = parseTestSuccess(
            io.stdout.join(''),
            z.object({ resources: z.array(z.object({ resource: z.string(), actions: z.array(z.string()) })) }),
        );
        const catalog = index.data.resources.flatMap(({ resource, actions }) =>
            actions.length === 0 ? [resource] : actions.map((action) => `${resource} ${action}`),
        );
        expect(catalog).toEqual([
            'automation-templates list-templates',
            'automation-templates get-template',
            'automations create-public',
            'channels list',
            'channels get',
            'companies list',
            'companies create',
            'companies bulk-update',
            'companies merge',
            'companies get',
            'companies update',
            'companies get-activity',
            'companies get-history',
            'companies get-identities',
            'companies add-people',
            'groups list',
            'identify',
            'integrations list',
            'people list',
            'people create',
            'people bulk-update',
            'people merge',
            'people get',
            'people update',
            'people get-history',
            'people get-identities',
            'people get-source-stats',
            'stories list',
            'stories get',
            'topics list',
            'topics bulk-update',
            'topics merge',
            'topics get',
            'topics update',
            'topics archive',
            'topics get-groups',
            'topics get-history',
            'topics get-people',
            'whoami',
        ]);
    });
});
