import { z } from 'zod';
import { createModemCliCommand } from '../commands/api-command.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { createAuthenticatedTestCliIo, createTestCliIo, TEST_CLI_API_KEY, type TestCliIo } from '../core/test-cli-io.ts';
import type { CliFetch } from '../http/http-transport.ts';
import { writeCliFailure } from '../output/cli-output.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import {
    agentJsonObjectSchema as testAgentJsonObjectSchema,
    agentJsonValueSchema as testAgentJsonValueSchema,
} from './agent-command-invocation.ts';
import { addAllPagesResponseBytes } from './agent-commands.ts';
import { collectAgentOperationSemanticIssues } from './command-input-validation.ts';

interface CapturedRequest {
    readonly url: string;
    readonly init?: RequestInit;
}

const testNextStepSchema = z.object({ action: z.string(), argv: z.array(z.string()) });

/** Parses emitted command JSON through the fields each test consumes. */
function parseTestJson<Output>(serialized: string, schema: z.ZodType<Output>): Output {
    return schema.parse(JSON.parse(serialized));
}

/** Returns a caught CLI exit after checking the runtime error class. */
function requireCliExit(cause: unknown): CliExit {
    if (cause instanceof CliExit) return cause;
    throw new Error('Expected command to throw CliExit', { cause });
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

    it('discovers generated commands as compact JSON without authentication or fetch', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync(['node', 'modem', 'commands', 'list', 'topics']);

        const rawOutput = io.stdout.join('');
        const rawDiscovery = parseTestJson(rawOutput, testAgentJsonObjectSchema);
        const discovery = z
            .object({
                provenance: z.object({ source: z.string(), sha256: z.string() }),
                capabilities: z.object({
                    topic_shortcuts: z.array(
                        z.object({
                            command: z.string(),
                            canonical_operation_id: z.string().optional(),
                            client_side: z.boolean().optional(),
                            argv: z.array(z.string()),
                        }),
                    ),
                }),
                commands: z.array(testAgentJsonValueSchema),
            })
            .parse(rawDiscovery);
        expect(rawOutput).toBe(`${JSON.stringify(rawDiscovery)}\n`);
        expect(fetchCalls).toBe(0);
        expect(discovery.provenance).toMatchObject({ source: 'bundled_openapi', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(discovery.capabilities.topic_shortcuts).toContainEqual({
            command: 'topics archive',
            argv: ['modem', 'topics', 'archive', '<topicId>'],
            canonical_operation_id: 'topics.update',
        });
        expect(discovery.capabilities.topic_shortcuts).toContainEqual({
            command: 'topics url',
            argv: ['modem', 'topics', 'url', '<topicId>', '--org', '<orgSlug>'],
            client_side: true,
        });
        expect(discovery.capabilities.topic_shortcuts).not.toContainEqual(expect.objectContaining({ command: 'topics open' }));
        expect(discovery.commands).toContainEqual(
            expect.objectContaining({
                command: 'topics update',
                argv: ['modem', 'topics', 'update', '<topicId>', '--input', '<json>'],
                operation_id: 'topics.update',
                method: 'PATCH',
                path: '/topics/{topicId}',
                input_destination: 'body',
                side_effect: 'mutation',
                idempotency: 'optional',
                capabilities: expect.arrayContaining(['dry_run', 'idempotency', 'server_plan', 'archive_shortcuts']),
            }),
        );
        expect(discovery.commands).toContainEqual(
            expect.objectContaining({
                command: 'topics list',
                capabilities: expect.arrayContaining(['field_projection', 'pagination', 'jsonl', 'dashboard_url']),
            }),
        );
    });

    it('describes exact input and output schemas without authentication or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync(['node', 'modem', 'describe', 'topics', 'update']);

        const description = parseTestJson(
            io.stdout.join(''),
            z.object({
                operation_id: z.string(),
                path_parameters: z.array(z.object({ name: z.string() })),
                input_schema: z.object({ properties: testAgentJsonObjectSchema }),
                output_schema: testAgentJsonValueSchema,
                examples: z.array(z.object({ argv: z.array(z.string()) })),
                provenance: z.object({ artifact: z.string() }),
                capabilities: z.array(z.string()),
            }),
        );
        expect(fetchCalls).toBe(0);
        expect(description.operation_id).toBe('topics.update');
        expect(description.path_parameters).toEqual([expect.objectContaining({ name: 'topicId' })]);
        expect(description.input_schema.properties).toHaveProperty('priority');
        expect(description.output_schema).toBeDefined();
        expect(description.examples[0]?.argv).toContain('--dry-run');
        expect(description.provenance.artifact).toBe('openapi/openapi.json');
        expect(description.capabilities).toEqual(expect.arrayContaining(['dry_run', 'idempotency']));
    });

    it('describes the groups list exactly-one input schema without authentication or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return new Response();
        });

        await command.parseAsync(['node', 'modem', 'describe', 'groups', 'list', '--input-only']);

        const description = parseTestJson(
            io.stdout.join(''),
            z.object({
                operation_id: z.string(),
                input_required: z.boolean(),
                input_schema: z.object({ oneOf: z.array(testAgentJsonObjectSchema) }),
            }),
        );
        expect(description.operation_id).toBe('groups.list');
        expect(description.input_required).toBe(true);
        expect(description.input_schema.oneOf).toEqual([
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
            nextSteps: [{ action: 'list_commands', argv: ['modem', 'commands', 'list', 'topics'] }],
        } satisfies Partial<CliExit>);
    });

    it('routes an unknown describe resource back to the unfiltered command list', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(command.parseAsync(['node', 'modem', 'describe', 'artifact'])).rejects.toMatchObject({
            code: 'CLI_COMMAND_RESOURCE_UNKNOWN',
            safeDetails: { resources: expect.arrayContaining(['topics', 'companies']) },
            nextSteps: [{ action: 'list_commands', argv: ['modem', 'commands', 'list'] }],
        } satisfies Partial<CliExit>);
    });

    it('keeps full identify prose in discovery while exposing a separate help summary', async () => {
        const commandsIo = createTestCliIo();
        await createAgentTestCommand(commandsIo, async () => new Response()).parseAsync(['node', 'modem', 'commands', 'list']);
        const discovery = parseTestJson(
            commandsIo.stdout.join(''),
            z.object({ commands: z.array(z.object({ command: z.string(), description: z.string(), help_summary: z.string() })) }),
        );
        const identify = discovery.commands.find(({ command }) => command === 'identify');
        expect(identify).toMatchObject({
            help_summary: 'Link external records to people and companies',
        });
        expect(identify?.description).toContain('Modem owns all matching.');
        expect(identify?.description).toContain('\n\n**Person**');

        const describeIo = createTestCliIo();
        await createAgentTestCommand(describeIo, async () => new Response()).parseAsync([
            'node',
            'modem',
            'describe',
            'identify',
            '--input-only',
        ]);
        const description = parseTestJson(describeIo.stdout.join(''), z.object({ description: z.string(), help_summary: z.string() }));
        expect(description.help_summary).toBe('Link external records to people and companies');
        expect(description.description).toBe(identify?.description);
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

        const plan = parseTestJson(
            io.stdout.join(''),
            z.object({
                sent: z.boolean(),
                request: z.object({ url: z.string(), headers: z.record(z.string(), z.string()), body: testAgentJsonValueSchema }),
                next_steps: z.array(testNextStepSchema),
            }),
        );
        expect(fetchCalls).toBe(0);
        expect(plan.sent).toBe(false);
        expect(plan.request.url).toBe('https://api.modem.dev/v1/topics/11111111-1111-4111-8111-111111111111');
        expect(plan.request.headers).not.toHaveProperty('authorization');
        expect(plan.request.headers).toHaveProperty('idempotency-key');
        expect(plan.request.body).toEqual({ priority: 'high' });
        expect(plan.next_steps[0]?.argv).toEqual(
            expect.arrayContaining([
                'modem',
                'topics',
                'update',
                '11111111-1111-4111-8111-111111111111',
                '--input',
                expect.stringMatching(/^@/u),
                '--input-sha256',
                expect.stringMatching(/^[0-9a-f]{64}$/u),
                '--idempotency-key',
            ]),
        );
        expect(JSON.stringify(plan.next_steps[0]?.argv)).not.toContain('{"priority":"high"}');
    });

    it('preserves disabled idempotency and output files in mutation dry-run execution argv', async () => {
        const io = createTestCliIo();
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
            '--no-idempotency',
            '--output-file',
            'topic.json',
        ]);

        const plan = parseTestJson(io.stdout.join(''), z.object({ next_steps: z.array(testNextStepSchema) }));
        expect(plan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--no-idempotency', '--output-file', 'topic.json']));
        expect(plan.next_steps[0]?.argv).not.toContain('--idempotency-key');
    });

    it('materializes validated stdin input outside the dry-run execution argv', async () => {
        const input = '{"priority":"high"}';
        const io = createTestCliIo({ stdin: input });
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
            '-',
            '--dry-run',
            '--format',
            'json',
        ]);

        const plan = parseTestJson(io.stdout.join(''), z.object({ next_steps: z.array(testNextStepSchema) }));
        const argv = plan.next_steps[0]?.argv ?? [];
        expect(argv[argv.indexOf('--input') + 1]).toMatch(/^@/u);
        expect(argv).toContain('--input-sha256');
        expect(JSON.stringify(argv)).not.toContain(input);
        expect(argv).not.toContain('-');
        expect(io.stdinReads.count).toBe(1);
    });

    it('builds a server-aware single-resource PATCH plan without sending the mutation', async () => {
        const io = createAuthenticatedTestCliIo();
        const requests: CapturedRequest[] = [];
        const command = createAgentTestCommand(io, async (input, init) => {
            requests.push({ url: String(input), init });
            return Response.json({
                id: '11111111-1111-4111-8111-111111111111',
                priority: 'low',
                title: 'Billing issue',
            });
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '{"priority":"high"}',
            '--plan',
            '--format',
            'json',
        ]);

        expect(requests).toHaveLength(1);
        expect(requests[0]?.init?.method).toBe('GET');
        expect(requests[0]?.init?.body).toBeUndefined();
        const plan = parseTestJson(
            io.stdout.join(''),
            z
                .object({
                    plan: z.boolean(),
                    sent: z.boolean(),
                    requested_changes: testAgentJsonValueSchema,
                    diff: testAgentJsonObjectSchema,
                    next_steps: z.array(testNextStepSchema),
                })
                .passthrough(),
        );
        expect(plan).toMatchObject({
            plan: true,
            sent: false,
            organization_id: 'org-test',
            tenant_binding: 'cli_whoami',
            concurrency_protection: 'unavailable',
            requested_changes: { priority: 'high' },
            diff: {
                priority: {
                    before: 'low',
                    before_present: true,
                    requested: 'high',
                    changed: true,
                },
            },
        });
        const executeArgv = plan.next_steps[0]?.argv ?? [];
        expect(executeArgv.slice(0, 4)).toEqual(['modem', 'topics', 'update', '11111111-1111-4111-8111-111111111111']);
        expect(executeArgv).toContain('--idempotency-key');
        expect(executeArgv).not.toContain('--plan');
    });

    it('keeps the planned execution argv runnable after the plan claimed the output file', async () => {
        const io = createAuthenticatedTestCliIo();
        const requests: CapturedRequest[] = [];
        const command = createAgentTestCommand(io, async (input, init) => {
            requests.push({ url: String(input), init });
            return Response.json({ id: '11111111-1111-4111-8111-111111111111', priority: 'low' });
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '{"priority":"high"}',
            '--plan',
            '--output-file',
            'plan.json',
            '--format',
            'json',
        ]);

        expect(requests).toHaveLength(1);
        expect(requests[0]?.init?.method).toBe('GET');
        const written = parseTestJson(
            io.files.get('/workspace/plan.json') ?? '{}',
            z.object({ plan: z.boolean(), next_steps: z.array(testNextStepSchema) }),
        );
        expect(written.plan).toBe(true);

        // Following the advertised command must not deterministically fail on the file the plan just wrote.
        const executeArgv = written.next_steps[0]?.argv ?? [];
        expect(written.next_steps[0]?.action).toBe('execute_request');
        expect(executeArgv).not.toContain('--output-file');
        expect(executeArgv).not.toContain('plan.json');
        expect(executeArgv).toContain('--idempotency-key');
    });

    it('plans without refusing an output path a dry run would never write', async () => {
        const io = createAuthenticatedTestCliIo({ files: { 'topic.json': '{}' } });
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
            'topic.json',
            '--format',
            'json',
        ]);

        expect(fetchCalls).toBe(0);
        const plan = parseTestJson(io.stdout.join(''), z.object({ dry_run: z.boolean(), next_steps: z.array(testNextStepSchema) }));
        expect(plan.dry_run).toBe(true);
        // The dry run never touched the file, so the replay keeps the destination the caller asked for.
        expect(plan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--output-file', 'topic.json']));
        expect(io.files.get('/workspace/topic.json')).toBe('{}');
    });

    it.each([
        {
            resource: 'companies',
            resourceId: '123',
            input: '{"name":"New name"}',
            current: { id: '123', name: 'Old name' },
            field: 'name',
            before: 'Old name',
            requested: 'New name',
        },
        {
            resource: 'people',
            resourceId: '456',
            input: '{"displayName":"Ada Lovelace"}',
            current: { id: '456', displayName: 'Ada' },
            field: 'displayName',
            before: 'Ada',
            requested: 'Ada Lovelace',
        },
    ])(
        'plans $resource update from its canonical GET state',
        async ({ resource, resourceId, input, current, field, before, requested }) => {
            const io = createAuthenticatedTestCliIo();
            const methods: string[] = [];
            const command = createAgentTestCommand(io, async (_requestInput, init) => {
                methods.push(init?.method ?? '');
                return Response.json(current);
            });

            await command.parseAsync(['node', 'modem', resource, 'update', resourceId, '--input', input, '--plan', '--format', 'json']);

            expect(methods).toEqual(['GET']);
            const plan = parseTestJson(io.stdout.join(''), z.object({ diff: testAgentJsonObjectSchema }));
            expect(plan.diff[field]).toMatchObject({ before, requested, changed: true });
        },
    );

    it('supports server-aware archive planning and rejects planning for bulk mutations explicitly', async () => {
        const topicId = '11111111-1111-4111-8111-111111111111';
        const archiveIo = createAuthenticatedTestCliIo();
        let archiveFetchCalls = 0;
        const archiveCommand = createAgentTestCommand(archiveIo, async (_input, init) => {
            archiveFetchCalls += 1;
            expect(init?.method).toBe('GET');
            return Response.json({ id: topicId, archivedAt: null, archivedReason: null });
        });
        await archiveCommand.parseAsync([
            'node',
            'modem',
            'topics',
            'archive',
            topicId,
            '--reason',
            'duplicate',
            '--plan',
            '--format',
            'json',
        ]);
        expect(archiveFetchCalls).toBe(1);
        expect(JSON.parse(archiveIo.stdout.join(''))).toMatchObject({
            requested_changes: { archived: true, archivedReason: 'duplicate' },
            diff: {
                archived: { before: false, before_present: true, requested: true },
                archivedReason: { before: null, requested: 'duplicate' },
            },
        });

        const bulkIo = createTestCliIo();
        let bulkFetchCalls = 0;
        const bulkCommand = createAgentTestCommand(bulkIo, async () => {
            bulkFetchCalls += 1;
            return new Response();
        });
        await expect(
            bulkCommand.parseAsync([
                'node',
                'modem',
                'people',
                'bulk-update',
                '--input',
                '{"people":[{"personId":"123","isVip":true}]}',
                '--plan',
            ]),
        ).rejects.toMatchObject({
            code: 'CLI_PLAN_UNSUPPORTED',
            safeDetails: {
                supported_operations: ['companies.update', 'people.update', 'topics.update'],
            },
        } satisfies Partial<CliExit>);
        await expect(
            bulkCommand.parseAsync([
                'node',
                'modem',
                'topics',
                'merge',
                '--input',
                '{"targetTopicId":"11111111-1111-4111-8111-111111111111","sourceTopicIds":["22222222-2222-4222-8222-222222222222"]}',
                '--plan',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_PLAN_UNSUPPORTED' } satisfies Partial<CliExit>);
        expect(bulkFetchCalls).toBe(0);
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

    it('supports topic archive and unarchive sugar through the canonical update operation', async () => {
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

        const plan = parseTestJson(
            dryRunIo.stdout.join(''),
            z.object({
                request: z.object({ body: testAgentJsonValueSchema, headers: z.record(z.string(), z.string()) }),
                next_steps: z.array(testNextStepSchema),
            }),
        );
        expect(plan.request.body).toEqual({ archived: true, archivedReason: 'duplicate' });
        expect(plan.request.headers).toHaveProperty('idempotency-key');
        expect(plan.next_steps[0]?.argv.slice(0, 4)).toEqual(['modem', 'topics', 'update', topicId]);

        const liveIo = createAuthenticatedTestCliIo();
        let capturedRequest: CapturedRequest | undefined;
        const liveCommand = createAgentTestCommand(liveIo, async (input, init) => {
            capturedRequest = { url: String(input), init };
            return Response.json({ id: topicId, archivedAt: null });
        });
        await liveCommand.parseAsync(['node', 'modem', 'topics', 'unarchive', topicId, '--format', 'json']);
        expect(capturedRequest?.init?.body).toBe('{"archived":false}');
        expect(new Headers(capturedRequest?.init?.headers).get('Idempotency-Key')).toBeTruthy();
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
        expect([...io.files.keys()].filter((filePath) => filePath.includes('/replay/'))).toEqual([]);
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
            data: [{ id: '1' }, { id: '2' }, { id: '3' }],
            totalCount: 3,
            page: 1,
            limit: 2,
        });
        expect(io.stderr.join('')).toContain('Fetched 3 items across 2 pages');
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
            item_count: 3,
            total_count: 3,
            page: 1,
            limit: 2,
            pages_fetched: 2,
            complete: true,
        });
    });

    it('projects paginated item fields while preserving envelope metadata', async () => {
        const io = createAuthenticatedTestCliIo();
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

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'list',
            '--page',
            '2',
            '--limit',
            '2',
            '--fields',
            'id,title',
            '--format',
            'json',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toEqual({
            data: [
                { id: 'topic-1', title: 'Billing' },
                { id: 'topic-2', title: 'Auth' },
            ],
            totalCount: 12,
            page: 2,
            limit: 2,
            requestMarker: 'page-two',
        });
    });

    it('projects top-level object read fields and rejects unknown fields before fetching', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createAgentTestCommand(io, async () => {
            fetchCalls += 1;
            return Response.json({ id: '123', name: 'Acme', logoUrl: 'https://example.com/logo.png' });
        });

        await command.parseAsync(['node', 'modem', 'companies', 'get', '123', '--fields', 'id,name', '--format', 'json']);
        expect(JSON.parse(io.stdout.join(''))).toEqual({ id: '123', name: 'Acme' });
        expect(fetchCalls).toBe(1);

        await expect(command.parseAsync(['node', 'modem', 'companies', 'get', '123', '--fields', 'id,missingField'])).rejects.toMatchObject(
            {
                code: 'CLI_RESPONSE_FIELD_UNKNOWN',
                safeDetails: {
                    available_fields: expect.arrayContaining(['id', 'name', 'logoUrl']),
                },
            } satisfies Partial<CliExit>,
        );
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

        await command.parseAsync(['node', 'modem', 'people', 'get-history', '123', '--fields', 'history', '--format', 'json']);

        const payload = parseTestJson(
            io.stdout.join(''),
            z.object({
                history: z.array(testAgentJsonValueSchema),
                truncated: z.boolean(),
                returned_count: z.number(),
                total_count: z.number(),
                next_steps: z.array(testNextStepSchema),
            }),
        );
        expect(payload).toMatchObject({
            history: [{ id: 'history-1', operation: 'UPDATE' }],
            truncated: true,
            returned_count: 1,
            total_count: 3,
        });
        expect(payload.next_steps).toHaveLength(1);
        expect(payload.next_steps[0]).toMatchObject({
            action: 'retry_history_at_max_limit',
            argv: expect.arrayContaining(['--input', '{"limit":50}', '--fields', 'history']),
        });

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
        const maxPayload = parseTestJson(
            maxIo.stdout.join(''),
            z.object({ truncated: z.boolean(), next_steps: z.array(testAgentJsonValueSchema) }),
        );
        expect(maxPayload.truncated).toBe(true);
        expect(maxPayload.next_steps).toEqual([]);
    });

    it('streams JSONL items for --all without wrapping the page envelope', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async (input) => {
            const page = new URL(String(input)).searchParams.get('page') ?? '1';
            return Response.json(
                page === '1'
                    ? { data: [{ id: '1', name: 'One' }], totalCount: 2, page: 1, limit: 1 }
                    : { data: [{ id: '2', name: 'Two' }], totalCount: 2, page: 2, limit: 1 },
            );
        });

        await command.parseAsync(['node', 'modem', 'companies', 'list', '--all', '--limit', '1', '--fields', 'name', '--format', 'jsonl']);

        expect(io.stdout.join('')).toBe('{"name":"One"}\n{"name":"Two"}\n');
    });

    it('makes streamed JSONL terminal-safe while preserving the U+009B value', async () => {
        const io = createAuthenticatedTestCliIo({ stdoutIsTTY: true });
        const command = createAgentTestCommand(io, async () =>
            Response.json({ data: [{ id: '1', name: '\u009B' }], totalCount: 1, page: 1, limit: 1 }),
        );

        await command.parseAsync(['node', 'modem', 'companies', 'list', '--all', '--limit', '1', '--format', 'jsonl']);

        const line = io.stdout.join('');
        expect(line).not.toContain('\u009B');
        expect(line).toContain('\\u009b');
        expect(JSON.parse(line)).toMatchObject({ name: '\u009B' });
    });

    it('streams every item when a page is shorter than limit, matching the non-streaming path exactly', async () => {
        // The API computes totalCount and the page rows in two unsynchronised queries, so a short first
        // page is real. Deriving progress from (page-1)*limit made --all stop early for jsonl only.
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
            '--all',
            '--limit',
            '2',
            '--fields',
            'id',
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
            '--fields',
            'id',
            '--format',
            'json',
        ]);

        const streamed = jsonLinesIo.stdout
            .join('')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
        const collected = parseTestJson(jsonIo.stdout.join(''), z.object({ data: z.array(testAgentJsonValueSchema) })).data;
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
            await command.parseAsync(['node', 'modem', 'companies', 'list', '--all', '--limit', '1', '--format', 'jsonl']);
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

    it('retains partial batch results, reports counts, exits nonzero, and provides a failed-only retry argv', async () => {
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
                '--format',
                'json',
            ]);
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'CLI_BATCH_PARTIAL_FAILURE',
            exitCode: 1,
            outputAlreadyWritten: true,
            nextSteps: [expect.objectContaining({ action: 'retry_failed_items' })],
        } satisfies Partial<CliExit>);

        // Exactly what the bootstrap does with a caught CliExit, so this asserts on emitted bytes.
        writeCliFailure(io, requireCliExit(error), 'json');
        const payload = parseTestJson(
            io.stdout.join(''),
            z.object({
                results: z.array(testAgentJsonValueSchema),
                batch_summary: z.object({
                    success_count: z.number(),
                    failure_count: z.number(),
                    failed_identifiers: z.array(z.object({ index: z.number(), field: z.string(), value: z.string() })),
                }),
                next_steps: z.array(testNextStepSchema),
            }),
        );
        expect(payload.results).toHaveLength(2);
        expect(payload.batch_summary).toEqual({
            success_count: 1,
            failure_count: 1,
            failed_identifiers: [{ index: 1, field: 'personId', value: '202' }],
        });
        const retryArgv = payload.next_steps[0]?.argv ?? [];
        expect(payload.next_steps[0]?.action).toBe('retry_failed_items');
        expect(retryArgv.slice(0, 3)).toEqual(['modem', 'people', 'bulk-update']);
        const retryInput = retryArgv[retryArgv.indexOf('--input') + 1] ?? '';
        expect(retryInput).toMatch(/^@/u);
        expect(JSON.parse(await io.readFile(retryInput.slice(1)))).toEqual({
            people: [{ personId: '202', displayName: 'Missing' }],
        });
        expect(retryArgv).not.toContain('--idempotency-key');
        expect(retryArgv).not.toContain('--output-file');
    });

    it('repeats the failed-only retry on the stdout receipt when batch results go to a file', async () => {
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
        expect(error).toMatchObject({ code: 'CLI_BATCH_PARTIAL_FAILURE', outputAlreadyWritten: true } satisfies Partial<CliExit>);
        writeCliFailure(io, requireCliExit(error), 'json');

        // A caller reading only stdout still gets the retry, without opening the artifact.
        const receipt = parseTestJson(io.stdout.join(''), z.object({ path: z.string(), next_steps: z.array(testNextStepSchema) }));
        expect(receipt.next_steps.map(({ action }) => action)).toEqual(['read_output_artifact', 'retry_failed_items']);
        const receiptRetryArgv = receipt.next_steps[1]?.argv ?? [];
        expect(receiptRetryArgv).not.toContain('--output-file');
        const receiptRetryInput = receiptRetryArgv[receiptRetryArgv.indexOf('--input') + 1] ?? '';
        expect(receiptRetryInput).toMatch(/^@/u);
        expect(JSON.parse(await io.readFile(receiptRetryInput.slice(1)))).toEqual({
            people: [{ personId: '202', displayName: 'Missing' }],
        });

        const written = parseTestJson(
            io.files.get('/workspace/batch.json') ?? '{}',
            z.object({
                batch_summary: z.object({ failure_count: z.number() }),
                next_steps: z.array(z.object({ action: z.string() })),
            }),
        );
        expect(written.batch_summary.failure_count).toBe(1);
        expect(written.next_steps.map(({ action }) => action)).toEqual(['retry_failed_items']);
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
            expectedRetryInput: {
                targetCompanyId: '100',
                sourceCompanyIds: ['102', '103'],
            },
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
            expectedRetryInput: {
                targetPersonId: '200',
                sourcePersonIds: ['202'],
            },
            expectedIdentifiers: [{ index: 1, field: 'personId', value: '202' }],
        },
    ])(
        'retries only failed $resource merge sources while preserving the target and mergedCount',
        async ({ resource, input, results, expectedRetryInput, expectedIdentifiers }) => {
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
                nextSteps: [expect.objectContaining({ action: 'retry_failed_items' })],
            } satisfies Partial<CliExit>);
            const payload = parseTestJson(
                io.stdout.join(''),
                z.object({
                    mergedCount: z.number(),
                    results: z.array(testAgentJsonValueSchema),
                    batch_summary: z.object({ failed_identifiers: z.array(testAgentJsonValueSchema) }),
                }),
            );
            expect(payload.mergedCount).toBe(1);
            expect(payload.results).toEqual(results);
            expect(payload.batch_summary.failed_identifiers).toEqual(expectedIdentifiers);

            const retryArgv = requireCliExit(error).nextSteps[0]?.argv ?? [];
            const retryInputReference = retryArgv[retryArgv.indexOf('--input') + 1] ?? '';
            expect(retryInputReference).toMatch(/^@/u);
            expect(JSON.parse(await io.readFile(retryInputReference.slice(1)))).toEqual(expectedRetryInput);
            expect(retryArgv).toContain('--input-sha256');
            expect(retryArgv).not.toContain('--idempotency-key');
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
            nextSteps: expect.arrayContaining([expect.objectContaining({ action: 'retry_request' })]),
        } satisfies Partial<CliExit>);
        const cliError = requireCliExit(error);
        const retryArgv = cliError.nextSteps[0]?.argv ?? [];
        expect(retryArgv.slice(0, 4)).toEqual(['modem', 'topics', 'update', '11111111-1111-4111-8111-111111111111']);
        expect(retryArgv[retryArgv.indexOf('--idempotency-key') + 1]).toBe(cliError.idempotencyKey);
        expect(retryArgv[retryArgv.indexOf('--input') + 1]).toMatch(/^@/u);
        expect(retryArgv).toContain('--input-sha256');
        expect(retryArgv[retryArgv.indexOf('--expected-org-id') + 1]).toBe('org-test');
        expect(JSON.stringify(retryArgv)).not.toContain('{"priority":"high"}');
    });

    it('supports compact, input-only, and projected command descriptions', async () => {
        const compactIo = createTestCliIo();
        await createAgentTestCommand(compactIo, async () => new Response()).parseAsync([
            'node',
            'modem',
            'describe',
            'topics',
            'update',
            '--compact',
        ]);
        const compact = parseTestJson(compactIo.stdout.join(''), testAgentJsonObjectSchema);
        expect(compact).toMatchObject({
            command: 'topics update',
            input_fields: expect.arrayContaining(['archived', 'priority']),
        });
        expect(compact).not.toHaveProperty('input_schema');

        const inputIo = createTestCliIo();
        await createAgentTestCommand(inputIo, async () => new Response()).parseAsync([
            'node',
            'modem',
            'describe',
            'topics',
            'update',
            '--input-only',
            '--fields',
            'command,input_schema',
        ]);
        expect(Object.keys(parseTestJson(inputIo.stdout.join(''), testAgentJsonObjectSchema))).toEqual(['command', 'input_schema']);
    });

    it('writes explicit output files and returns a compact integrity receipt', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createAgentTestCommand(io, async () => Response.json({ data: [{ id: '1' }], totalCount: 1, page: 1, limit: 50 }));

        await command.parseAsync(['node', 'modem', 'people', 'list', '--output-file', 'people.json', '--format', 'json']);

        const receipt = parseTestJson(
            io.stdout.join(''),
            z.object({
                path: z.string(),
                item_count: z.number(),
                total_count: z.number(),
                page: z.number(),
                limit: z.number(),
                pages_fetched: z.number(),
                complete: z.boolean(),
                sha256: z.string(),
                next_steps: z.array(testAgentJsonValueSchema),
            }),
        );
        expect(receipt.path).toBe('/workspace/people.json');
        expect(receipt).toMatchObject({
            item_count: 1,
            total_count: 1,
            page: 1,
            limit: 50,
            pages_fetched: 1,
            complete: true,
        });
        expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(receipt.next_steps).toEqual([
            expect.objectContaining({
                action: 'read_output_artifact',
                argv: expect.arrayContaining(['modem', 'artifact', 'read', '/workspace/people.json']),
            }),
        ]);
        expect(io.files.get('/workspace/people.json')).toContain('"totalCount":1');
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
                    idempotency_key: z.string().optional(),
                    details: testAgentJsonObjectSchema.optional(),
                }),
                next_steps: z.array(testNextStepSchema),
            }),
        );
        expect(failure.error.idempotency_key).toBe('agent-retry-1');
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

    it('moves over-budget JSON into a deterministic cache artifact', async () => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '10' } });
        const command = createAgentTestCommand(io, async () => Response.json({ id: 'company-1', description: 'long output' }));

        await command.parseAsync(['node', 'modem', 'companies', 'get', '101', '--format', 'json']);

        const receipt = parseTestJson(io.stdout.join(''), z.object({ path: z.string(), automatic: z.boolean(), byte_count: z.number() }));
        expect(receipt.automatic).toBe(true);
        expect(receipt.path).toMatch(/^\/home\/test\/\.cache\/modem\/artifacts\/[a-f0-9]{64}\.json$/);
        expect(receipt.byte_count).toBeGreaterThan(10);
        expect(io.files.get(receipt.path)).toBe('{"id":"company-1","description":"long output"}');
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
        expect(cliError.nextSteps[0]).toMatchObject({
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
                batch_item_outcome: 'indeterminate',
                binding_reason: reason,
                idempotency_key: 'batch-binding-key',
            }),
        } satisfies Partial<CliExit>);
        const cliError = requireCliExit(error);
        expect(cliError.nextSteps.map(({ action }) => action)).toContain('replay_request');
        expect(cliError.nextSteps.map(({ action }) => action)).not.toContain('retry_failed_items');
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
                batch_item_outcome: 'indeterminate',
                binding_reason: 'merge_result_identifier_mismatch',
            }),
        } satisfies Partial<CliExit>);
        expect(requireCliExit(error).nextSteps.map(({ action }) => action)).not.toContain('retry_failed_items');
    });

    it('rejects inherited description field names instead of projecting prototype properties', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());

        await expect(
            command.parseAsync(['node', 'modem', 'describe', 'topics', 'update', '--fields', 'constructor']),
        ).rejects.toMatchObject({ code: 'CLI_DESCRIBE_FIELD_UNKNOWN', exitCode: 3 } satisfies Partial<CliExit>);
        expect(io.stdout.join('')).toBe('');
    });

    it('keeps the generated command catalog complete against the bundled OpenAPI artifact', async () => {
        const io = createTestCliIo();
        const command = createAgentTestCommand(io, async () => new Response());
        await command.parseAsync(['node', 'modem', 'commands', 'list']);

        const discovery = parseTestJson(io.stdout.join(''), z.object({ commands: z.array(z.object({ command: z.string() })) }));
        const catalog = discovery.commands;
        expect(catalog.map(({ command: commandName }) => commandName)).toEqual([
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
            'people list',
            'people create',
            'people bulk-update',
            'people merge',
            'people get',
            'people update',
            'people get-history',
            'people get-identities',
            'people get-source-stats',
            'topics list',
            'topics bulk-update',
            'topics merge',
            'topics get',
            'topics update',
            'topics get-groups',
            'topics get-history',
            'topics get-people',
            'whoami',
        ]);
    });
});
