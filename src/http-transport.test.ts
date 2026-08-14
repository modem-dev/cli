import { CliExit, mapHttpStatusToExitCode } from './cli-errors.ts';
import { classifyApiResponse, parseApiResponseBody, sendApiRequest } from './http-transport.ts';

describe('HTTP transport', () => {
    it.each([
        [200, 0],
        [204, 0],
        [301, 1],
        [400, 3],
        [401, 2],
        [403, 3],
        [404, 4],
        [409, 3],
        [422, 3],
        [429, 5],
        [500, 1],
        [599, 1],
        [700, 1],
    ])('maps status %i to exit %i', (status, expected) => {
        expect(mapHttpStatusToExitCode(status)).toBe(expected);
    });

    it('uses manual redirects and returns raw plus parsed JSON', async () => {
        let capturedInit: RequestInit | undefined;
        const response = await sendApiRequest(
            async (_input, init) => {
                capturedInit = init;
                return new Response('{"ok":true}', { headers: { 'Content-Type': 'application/problem+json' } });
            },
            new URL('https://api.test/v1/topics'),
            { method: 'GET' },
        );

        expect(capturedInit?.redirect).toBe('manual');
        expect(response.rawText).toBe('{"ok":true}');
        expect(response.parsedBody).toEqual({ ok: true });
    });

    it('treats a truly empty body as absent, a literal JSON null as null, and falls back for malformed declared JSON', () => {
        expect(parseApiResponseBody(new Headers({ 'Content-Type': 'application/json' }), '')).toBeUndefined();
        expect(parseApiResponseBody(new Headers(), '')).toBeUndefined();
        expect(parseApiResponseBody(new Headers({ 'Content-Type': 'application/json' }), 'null')).toBeNull();
        expect(parseApiResponseBody(new Headers({ 'Content-Type': 'application/json' }), '{')).toBeUndefined();
        expect(parseApiResponseBody(new Headers({ 'Content-Type': 'text/plain' }), '{}')).toBeUndefined();
    });

    it('classifies network failure without exposing the request or API key', async () => {
        const secret = 'super-secret';
        let error: unknown;
        try {
            await sendApiRequest(
                async () => {
                    throw new Error(`failed with ${secret}`);
                },
                new URL('https://api.test/v1/topics'),
                { headers: { Authorization: `Bearer ${secret}` } },
            );
        } catch (caught) {
            error = caught;
        }
        expect(error).toMatchObject({
            exitCode: 1,
            message: 'Network request failed',
        } satisfies Partial<CliExit>);
        expect(String(error)).not.toContain(secret);
    });

    it('truncates decoded JSON error bodies on a UTF-8 code point boundary instead of splitting one', () => {
        const message = `${'a'.repeat(16_380)}€${'b'.repeat(64)}`;
        let error: unknown;
        try {
            classifyApiResponse({
                status: 500,
                headers: new Headers({ 'Content-Type': 'application/json' }),
                rawText: JSON.stringify({ message }),
                parsedBody: { message },
            });
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(CliExit);
        const safeBody = (error as CliExit).safeBody ?? '';
        expect(safeBody).not.toContain('�');
        expect(safeBody).toContain('…[truncated]');
    });

    it('omits opaque error bodies and carries only digest metadata', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 429,
                    headers: new Headers({ 'Retry-After': '10', 'Request-Id': 'req_1', 'Content-Type': 'text/plain' }),
                    rawText: 'echo super-secret',
                    parsedBody: undefined,
                },
                { secrets: ['super-secret'] },
            );
        } catch (caught) {
            error = caught;
        }
        expect(error).toMatchObject({
            exitCode: 5,
            retryAfter: '10',
            requestId: 'req_1',
            safeBody: undefined,
            safeDetails: expect.objectContaining({ body_omitted: true, byte_count: 17 }),
        });
        expect(JSON.stringify((error as CliExit).safeDetails)).not.toContain('super-secret');
    });

    it('redacts a JSON-escaped bearer after decoding the server error', () => {
        let error: unknown;
        const rawText = '{"code":"REJECTED","message":"Bearer modem\\u005ftest\\u005fkey"}';
        try {
            classifyApiResponse(
                {
                    status: 401,
                    headers: new Headers({ 'Content-Type': 'application/json' }),
                    rawText,
                    parsedBody: JSON.parse(rawText),
                },
                { secrets: ['modem_test_key'] },
            );
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({ message: 'Bearer [REDACTED]', code: 'REJECTED' });
        expect(JSON.stringify((error as CliExit).safeDetails)).not.toContain('modem_test_key');
    });

    it('streams a successful response to a reserved writer without applying the in-memory byte cap', async () => {
        const chunks: Uint8Array[] = [];
        const response = await sendApiRequest(
            async () => new Response('1234567890'),
            new URL('https://api.test/v1/export'),
            {},
            {
                maximumBodyBytes: 4,
                successfulBodyWriter: async (chunk) => {
                    chunks.push(chunk.slice());
                },
            },
        );

        expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')).toBe('1234567890');
        expect(response.rawText).toBe('');
        expect(response.parsedBody).toBeUndefined();
    });

    it('cancels a response as soon as the configured body limit is exceeded', async () => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new TextEncoder().encode('12345'));
            },
            cancel() {
                cancelled = true;
            },
        });

        await expect(
            sendApiRequest(async () => new Response(body), new URL('https://api.test/v1/topics'), {}, { maximumBodyBytes: 4 }),
        ).rejects.toMatchObject({ code: 'CLI_HTTP_RESPONSE_TOO_LARGE' });
        expect(cancelled).toBe(true);
    });

    it('times out while waiting for response headers', async () => {
        await expect(
            sendApiRequest(
                async () => new Promise<Response>(() => undefined),
                new URL('https://api.test/v1/topics'),
                {},
                { headerTimeoutMs: 5 },
            ),
        ).rejects.toMatchObject({ code: 'CLI_HTTP_HEADER_TIMEOUT' });
    });

    it('uses a bounded redacted server message and exposes 429 retry recovery metadata', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 429,
                    headers: new Headers({ 'Retry-After': '7', 'Request-Id': 'req_rate' }),
                    rawText: JSON.stringify({
                        code: 'RATE_LIMITED',
                        message: 'Slow down\nsecret-token',
                    }),
                    parsedBody: {
                        code: 'RATE_LIMITED',
                        message: 'Slow down\nsecret-token',
                    },
                },
                {
                    secrets: ['secret-token'],
                    idempotencyKey: 'retry-key',
                    retryNextStep: {
                        action: 'retry_request',
                        argv: ['modem', 'topics', 'update', 'topic-1', '--idempotency-key', 'retry-key'],
                    },
                },
            );
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            message: 'Slow down\\u000a[REDACTED]',
            code: 'RATE_LIMITED',
            retryable: true,
            retryAfter: '7',
            idempotencyKey: 'retry-key',
            nextSteps: [expect.objectContaining({ action: 'retry_request' })],
        } satisfies Partial<CliExit>);
        expect((error as CliExit).message).not.toContain('secret-token');
    });
});
