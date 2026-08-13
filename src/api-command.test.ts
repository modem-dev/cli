import { createModemCliCommand } from './api-command.ts';
import { CliExit } from './cli-errors.ts';
import { createAuthenticatedTestCliIo, createTestCliIo, TEST_CLI_API_KEY } from './test-cli-io.ts';

describe('Modem API command', () => {
    it('assembles an authenticated request with query, body, and idempotency', async () => {
        const io = createAuthenticatedTestCliIo();
        let capturedRequest: { url?: string; init?: RequestInit } = {};
        const command = createModemCliCommand({
            io,
            fetchImplementation: async (input, init) => {
                capturedRequest = { url: String(input), init };
                return new Response('{"created":true}', { status: 201, headers: { 'Request-Id': 'req_test' } });
            },
        });

        await command.parseAsync(['node', 'modem', 'api', 'post', '/topics?source=cli', '-q', 'tag=one', '-d', '{"name":"topic"}']);

        expect(capturedRequest.url).toBe('https://api.modem.dev/v1/topics?source=cli&tag=one');
        expect(capturedRequest.init?.method).toBe('POST');
        expect(capturedRequest.init?.body).toBe('{"name":"topic"}');
        const headers = new Headers(capturedRequest.init?.headers);
        expect(headers.get('Authorization')).toBe(`Bearer ${TEST_CLI_API_KEY}`);
        expect(headers.get('Content-Type')).toBe('application/json');
        expect(headers.get('Idempotency-Key')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
        expect(io.stdout.join('')).toBe('{"created":true}\n');
        expect(io.stderr.join('')).toBe('Status: 201  Request-Id: req_test\n');
    });

    it('reads a JSON request body from stdin without a credential-input collision', async () => {
        const io = createAuthenticatedTestCliIo({ stdin: '{"name":"stdin topic"}' });
        let requestBody: BodyInit | null | undefined;
        const command = createModemCliCommand({
            io,
            fetchImplementation: async (_input, init) => {
                requestBody = init?.body;
                return Response.json({ created: true }, { status: 201 });
            },
        });

        await command.parseAsync(['node', 'modem', 'api', 'POST', 'topics', '--data', '-']);

        expect(io.stdinReads.count).toBe(1);
        expect(requestBody).toBe('{"name":"stdin topic"}');
    });

    it('treats a truly empty successful response body as absent output, not a literal null', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createModemCliCommand({
            io,
            fetchImplementation: async () => new Response(null, { status: 204 }),
        });

        await command.parseAsync(['node', 'modem', 'api', 'DELETE', '/topics/1']);

        expect(io.stdout.join('')).toBe('');
        expect(io.stderr.join('')).toContain('Status: 204');
    });

    it('prints a redacted reusable dry-run plan without credentials or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createModemCliCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/topics',
            '--query',
            'access_token=query-secret',
            '--header',
            'X-Api-Key: header-secret',
            '--data',
            '{"name":"topic"}',
            '--dry-run',
            '--format',
            'json',
        ]);

        const plan = JSON.parse(io.stdout.join('')) as {
            sent: boolean;
            request: { url: string; headers: Record<string, string>; body: unknown };
            next_steps: { argv: string[] }[];
        };
        expect(fetchCalls).toBe(0);
        expect(plan.sent).toBe(false);
        expect(plan.request.url).toContain('access_token=%5BREDACTED%5D');
        expect(plan.request.headers['x-api-key']).toBe('[REDACTED]');
        expect(plan.request.headers).not.toHaveProperty('authorization');
        expect(plan.request.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/u);
        expect(plan.request.body).toEqual({ name: 'topic' });
        expect(plan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['modem', 'api', 'POST', '/topics', '--idempotency-key']));
        // The reusable argv sits in the same payload as the redacted request, so it must not hand the
        // secret straight back: it names the option to re-supply without echoing the value.
        expect(plan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--query', 'access_token=[REDACTED]']));
        expect(plan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--header', 'X-Api-Key: [REDACTED]']));
        expect(io.stdout.join('')).not.toContain('query-secret');
        expect(io.stdout.join('')).not.toContain('header-secret');
    });

    it('keeps non-credential query and header options intact in the recovery argv', async () => {
        const io = createTestCliIo();
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'GET',
            '/topics',
            '--query',
            'limit=10',
            '--header',
            'X-Trace-Id: abc123',
            '--dry-run',
            '--format',
            'json',
        ]);

        const plan = JSON.parse(io.stdout.join('')) as { next_steps: { argv: string[] }[] };
        // Redaction keys off the option NAME, so ordinary options stay runnable as-is.
        expect(plan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--query', 'limit=10']));
        expect(plan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--header', 'X-Trace-Id: abc123']));
    });

    it('redacts credential-shaped body fields from both the dry-run plan and its recovery argv', async () => {
        const io = createTestCliIo();
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/connections',
            '--data',
            '{"name":"topic","password":"body-secret","auth":{"api_key":"nested-secret"},"grants":[{"token":"array-secret"}]}',
            '--dry-run',
            '--format',
            'json',
        ]);

        const plan = JSON.parse(io.stdout.join('')) as { request: { body: unknown }; next_steps: { argv: string[] }[] };
        // The dry run still shows the request SHAPE — field names, nesting, and non-credential values
        // survive — because a plan you cannot review is not worth printing.
        expect(plan.request.body).toEqual({
            name: 'topic',
            password: '[REDACTED]',
            auth: { api_key: '[REDACTED]' },
            grants: [{ token: '[REDACTED]' }],
        });
        expect(plan.next_steps[0]?.argv).toEqual(
            expect.arrayContaining([
                '--data',
                '{"name":"topic","password":"[REDACTED]","auth":{"api_key":"[REDACTED]"},"grants":[{"token":"[REDACTED]"}]}',
            ]),
        );
        for (const secret of ['body-secret', 'nested-secret', 'array-secret']) {
            expect(io.stdout.join('')).not.toContain(secret);
        }
    });

    it('echoes an ordinary body literal and a body file reference back unchanged', async () => {
        const io = createTestCliIo({ files: { 'topic.json': '{"name":"topic","secret":"file-secret"}' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'api', 'POST', '/topics', '--data', '{"name":"topic"}', '--dry-run', '--json']);
        const literalPlan = JSON.parse(io.stdout.join('')) as { next_steps: { argv: string[] }[] };
        // Nothing was credential-shaped, so the literal is handed back byte-for-byte and stays runnable.
        expect(literalPlan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--data', '{"name":"topic"}']));

        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'api', 'POST', '/topics', '--data', '@topic.json', '--dry-run', '--json']);
        const filePlan = JSON.parse(io.stdout.join('')) as { request: { body: unknown }; next_steps: { argv: string[] }[] };
        // `@file` names a source rather than carrying the value, so the argv keeps it verbatim while the
        // resolved contents printed in the plan are still redacted.
        expect(filePlan.next_steps[0]?.argv).toEqual(expect.arrayContaining(['--data', '@topic.json']));
        expect(filePlan.request.body).toEqual({ name: 'topic', secret: '[REDACTED]' });
        expect(io.stdout.join('')).not.toContain('file-secret');
    });

    it('rejects misleading JSONL output before fetching', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createModemCliCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return Response.json([{ id: '1' }]);
            },
        });

        await expect(command.parseAsync(['node', 'modem', 'api', 'GET', '/topics', '--format', 'jsonl'])).rejects.toMatchObject({
            code: 'CLI_JSONL_REQUIRES_RECORDS',
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('advertises only the raw API formats that execution accepts', async () => {
        const io = createTestCliIo();
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await expect(command.parseAsync(['node', 'modem', 'api', '--help'])).rejects.toMatchObject({ exitCode: 0 });

        expect(io.stdout.join('')).toContain('--format <format>');
        expect(io.stdout.join('')).toContain('json or pretty');
        expect(io.stdout.join('')).not.toContain('json, pretty, or jsonl');
        expect(io.stdout.join('')).not.toContain('--base-url');
        expect(io.stdout.join('')).not.toContain('--api-key-file');
    });
});
