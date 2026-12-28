import { createCliHarness } from '../testing/cli-harness.ts';
import type { AgentJsonValue } from './agent-command-invocation.ts';
import { createEditedCatalogSpec, createTestSpecOperation } from './test-catalog.ts';

describe('generated commands: input that cannot be sent', () => {
    it.each([
        [['topics', 'list', '--input', '@'], 'CLI_INPUT_FILE_PATH_EMPTY'],
        [['topics', 'list', '--input', '@missing.json'], 'CLI_INPUT_UNREADABLE'],
        [['topics', 'list', '--limit', '5', '--input', '{"limit":5}'], 'CLI_PAGINATION_CONFLICT'],
        [['topics', 'list', '--page', '2', '--input', '{"page":2}'], 'CLI_PAGINATION_CONFLICT'],
        [['topics', 'list', '--all', '--input', '{"page":2}'], 'CLI_PAGINATION_CONFLICT'],
        [['topics', 'list', '--page', '1.5'], 'CLI_ARGUMENT_INVALID'],
    ])('%j exits 3 with %s before any request', async (argv, code) => {
        const harness = createCliHarness();

        const result = await harness.run(...argv);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe(code);
        expect(harness.fake.requests).toHaveLength(0);
    });
});

describe('generated commands: answers that cannot be trusted', () => {
    it.each([
        ['a page without its counts', { data: [] }, 'CLI_PAGINATION_RESPONSE_INVALID'],
        ['an empty page before the promised total', { data: [], totalCount: 3, page: 1, limit: 25 }, 'CLI_PAGINATION_NO_PROGRESS'],
    ])('--all fails on %s rather than report a complete list', async (_name, body, code) => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/topics', () => Response.json(body));

        const result = await harness.run('topics', 'list', '--all');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error?.code).toBe(code);
        expect(harness.fake.requestsTo('/v1/topics')).toHaveLength(1);
    });

    it('fails when a topic it should link to has no usable id', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/topics', () =>
            Response.json({ data: [{ id: '../settings', title: 'x' }], totalCount: 1, page: 1, limit: 25 }),
        );

        const result = await harness.run('topics', 'list', '--include-url', '--org', 'acme');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_TOPIC_URL_RESPONSE_INVALID', details: { path: '/data/0' } });
    });

    it.each([
        ['no per-row results', { updatedCount: 1 }, 'result_envelope_absent'],
        ['results that are not rows', { results: 'ok' }, 'result_envelope_invalid'],
    ])('a batch answered with %s is indeterminate, never complete', async (_name, body, reason) => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/people', () => Response.json(body));

        const result = await harness.run(
            'people',
            'bulk-update',
            '--input',
            JSON.stringify({ people: [{ personId: '101', isVip: true }] }),
        );

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
            details: { batch: { binding_reason: reason, summary: { outcome: 'indeterminate', unresolved_count: 1 } } },
        });
    });
});

describe('generated commands: batches', () => {
    const topicIds = [1, 2, 3].map((digit) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`);

    /** Runs one batch command against a server that answers with `answer`. */
    async function runBatch(argv: readonly string[], input: AgentJsonValue, answer: AgentJsonValue) {
        const harness = createCliHarness();
        harness.fake.failNext(`/v1/${argv[0]}`, () => Response.json(answer));
        return harness.run(...argv, '--input', JSON.stringify(input));
    }

    it('reports a topic bulk update that skipped an id as a success, naming the id', async () => {
        const answer = { updatedCount: 2, updatedTopicIds: [topicIds[0] ?? '', topicIds[2] ?? ''] };

        const result = await runBatch(['topics', 'bulk-update'], { topicIds, priority: 'high' }, answer);

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual(answer);
        expect(result.envelope().meta?.batch_summary).toMatchObject({
            confirmed_success_count: 2,
            unchanged_count: 1,
            unchanged_ids: [topicIds[1]],
        });
    });

    it('returns a merge count it cannot interpret as the server gave it', async () => {
        const input = { targetCompanyId: '9', sourceCompanyIds: ['1', '2'] };

        const result = await runBatch(['companies', 'merge'], input, { mergedCount: 1 });

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({ mergedCount: 1 });
        expect(result.envelope().meta).not.toHaveProperty('batch_summary');
    });

    it.each([
        ['people', { people: [{ displayName: 'Ada' }, { displayName: 'Ada' }] }, { displayName: 'Ada' }],
        [
            'companies',
            {
                companies: [
                    { domain: 'Acme.example', name: 'Acme' },
                    { domain: 'Acme.example', name: 'Acme' },
                ],
            },
            { domain: 'acme.example', name: 'Acme' },
        ],
    ])('creates two %s that look the same', async (resource, input, row) => {
        const results = [
            { ...row, success: true },
            { ...row, success: true },
        ];

        const result = await runBatch([resource, 'create'], input, { results });

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({ results });
    });
});

describe('generated commands: a write answered with no body', () => {
    const SPEC_PATH = '/work/spec.json';
    const spec = createEditedCatalogSpec((document) => {
        const path = { in: 'path', name: 'widgetId', required: true, schema: { type: 'string' } };
        document.paths['/widgets/{widgetId}'] = {
            parameters: [path],
            get: createTestSpecOperation('widgets.get', 'Get a widget'),
            delete: createTestSpecOperation('widgets.delete', 'Delete a widget'),
        };
    });
    const createWidgetHarness = () =>
        createCliHarness({ io: { env: { MODEM_CATALOG_FILE: SPEC_PATH }, files: { [SPEC_PATH]: spec.text } } });

    it.each([200, 204])('is a success when the status is %i', async (status) => {
        const harness = createWidgetHarness();
        harness.fake.failNext('/v1/widgets', () => new Response(null, { status }));

        const result = await harness.run('widgets', 'delete', 'w 1');

        expect(result.exitCode).toBe(0);
        expect(result.envelope()).toMatchObject({ ok: true, data: null });
        // The path parameter is declared once for the whole path, not on the operation.
        expect(harness.fake.requestsTo('/v1/widgets').map(({ method, path }) => `${method} ${path}`)).toEqual(['DELETE /v1/widgets/w%201']);
    });

    it('is still a failure for a read, which has nothing to show', async () => {
        const harness = createWidgetHarness();
        harness.fake.failNext('/v1/widgets', () => new Response(null, { status: 200 }));

        expect((await harness.run('widgets', 'get', '1')).envelope().error?.code).toBe('CLI_RESPONSE_INVALID');
    });
});

describe('generated commands: JSONL failures', () => {
    const firstPage = { data: [{ id: '1' }], totalCount: 2, page: 1, limit: 1 };
    const failure = { code: 'UPSTREAM_FAILED', message: 'Page failed' };

    it.each([
        ['the first page fails', [], '', 'UPSTREAM_FAILED'],
        ['a later page fails', [firstPage], '{"id":"1"}\n', 'UPSTREAM_FAILED'],
    ])('keeps stdout to records when %s', async (_name, pages, stdout, code) => {
        const harness = createCliHarness();
        for (const page of pages) harness.fake.failNext('/v1/companies', () => Response.json(page));
        harness.fake.failNext('/v1/companies', () => Response.json(failure, { status: 503 }));

        const result = await harness.run('companies', 'list', '--format', 'jsonl');

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe(stdout);
        expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: { code } });
    });

    it.each([
        [['--page', '2'], 'CLI_JSONL_PAGINATION_CONFLICT'],
        [['--page', 'x'], 'CLI_ARGUMENT_INVALID'],
    ])('keeps stdout empty when the command is refused for %j', async (options, code) => {
        const harness = createCliHarness();

        const result = await harness.run('topics', 'list', '--format', 'jsonl', ...options);

        expect(result.exitCode).toBe(3);
        expect(result.stdout).toBe('');
        expect(JSON.parse(result.stderr)).toMatchObject({ error: { code } });
        expect(harness.fake.requests).toHaveLength(0);
    });
});

describe('modem describe', () => {
    it.each([
        ['unarchive', { input_required: false, input_default: { archived: false } }, 'topics.archive'],
        ['url', { input_required: false, output_schema: { required: ['topic_id', 'organization_slug', 'dashboard_url'] } }, 'topics.url'],
    ])('describes the listed shortcut topics %s', async (action, contract, operationId) => {
        const result = await createCliHarness().run('describe', 'topics', action);

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ command: `topics ${action}`, path_parameters: [{ name: 'topicId' }], ...contract });
        expect(result.envelope().meta).toMatchObject({ operation_id: operationId });
    });

    it('shows the closed schema that input is checked against', async () => {
        const described = await createCliHarness().run('describe', 'companies', 'update');

        expect(described.data()).toMatchObject({
            input_schema: { additionalProperties: false, properties: { connections: { additionalProperties: false } } },
        });
    });

    it('leaves open what several schemas describe together, and what the spec opened itself', async () => {
        const part = (name: string) => ({ type: 'object', properties: { [name]: { type: 'string' } }, required: [name] });
        const schema = {
            type: 'object',
            properties: {
                combined: { allOf: [part('left'), part('right')] },
                extended: { ...part('base'), anyOf: [part('extra')] },
                labels: { type: 'object', properties: {}, additionalProperties: { type: 'string' } },
                either: { anyOf: [part('only'), { type: 'null' }] },
                list: { type: 'array', items: part('entry') },
            },
        };
        const spec = createEditedCatalogSpec((document) => {
            const operation = createTestSpecOperation('widgets.create', 'Create a widget');
            document.paths['/widgets'] = { post: { ...operation, requestBody: { content: { 'application/json': { schema } } } } };
        });
        const harness = createCliHarness({ io: { env: { MODEM_CATALOG_FILE: '/spec.json' }, files: { '/spec.json': spec.text } } });
        const dryRun = async (input: AgentJsonValue) =>
            (await harness.run('widgets', 'create', '--dry-run', '--input', JSON.stringify(input))).exitCode;

        expect((await harness.run('describe', 'widgets', 'create')).data().input_schema).toEqual({
            type: 'object',
            additionalProperties: false,
            properties: {
                ...schema.properties,
                either: { anyOf: [{ ...part('only'), additionalProperties: false }, { type: 'null' }] },
                list: { type: 'array', items: { ...part('entry'), additionalProperties: false } },
            },
        });
        expect(await dryRun({ combined: { left: 'l', right: 'r' }, extended: { base: 'b', extra: 'e' }, labels: { any: 'x' } })).toBe(0);
        expect(await dryRun({ either: { only: 'o', typo: 'x' } })).toBe(3);
        expect(await dryRun({ list: [{ entry: 'e', typo: 'x' }] })).toBe(3);
    });
});

describe('raw modem api', () => {
    it('prints an error body that is not valid text exactly as it arrived', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(
            '/v1/topics',
            () =>
                new Response(new Uint8Array([0xff, 0xfe, 0x00]), { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
        );

        const result = await harness.run('api', 'GET', '/topics');

        expect(result.exitCode).toBe(3);
        expect(result.stdoutBytes).toEqual(Buffer.from([0xff, 0xfe, 0x00]));
    });

    it('refuses a method the API does not have', async () => {
        const harness = createCliHarness();

        const result = await harness.run('api', 'BREW', '/topics');

        expect(result.envelope().error?.code).toBe('CLI_ARGUMENT_INVALID');
        expect(harness.fake.requests).toHaveLength(0);
    });
});
