import { CliExit, mapHttpStatusToExitCode } from '../core/cli-errors.ts';
import { createCliFailureEnvelope } from '../output/cli-output.ts';
import {
    classifyApiResponse,
    MAX_HTTP_RESPONSE_BODY_BYTES,
    MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
    parseApiResponseBody,
    sendApiRequest,
} from './http-transport.ts';

/** Requires a caught transport failure before tests inspect its safe structured fields. */
function requireCliExit(cause: unknown): CliExit {
    if (!(cause instanceof CliExit)) throw new Error('Expected the HTTP transport to throw CliExit');
    return cause;
}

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

    it('redacts successful decoded JSON, raw text, and output metadata before returning it', () => {
        const knownSecret = 'successful-response-secret';
        const rawText = JSON.stringify({ value: knownSecret, password: 'unrecognized-field-secret' });
        const response = classifyApiResponse(
            {
                status: 200,
                headers: new Headers({
                    'Content-Type': `Application/Json; reflected=${knownSecret}`,
                    'Request-Id': `request-${knownSecret}`,
                    'Retry-After': `retry-${knownSecret}`,
                }),
                rawText,
                parsedBody: JSON.parse(rawText),
            },
            { secrets: [knownSecret] },
        );

        expect(response.parsedBody).toEqual({ value: '[REDACTED]', password: '[REDACTED]' });
        expect(response.rawText).toBe('{"value":"[REDACTED]","password":"unrecognized-field-secret"}');
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(response.headers.get('request-id')).toBe('request-[REDACTED]');
        expect(response.headers.get('retry-after')).toBe('retry-[REDACTED]');
        expect(JSON.stringify(response.parsedBody)).not.toContain(knownSecret);
        expect(response.rawText).not.toContain(knownSecret);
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
                { retryableTransportFailure: true },
            );
        } catch (caught) {
            error = caught;
        }
        expect(error).toMatchObject({
            exitCode: 1,
            message: 'Network request failed',
            retryable: true,
        } satisfies Partial<CliExit>);
        expect(createCliFailureEnvelope(requireCliExit(error))).toMatchObject({ error: { retryable: true } });
        expect(String(error)).not.toContain(secret);
    });

    it('never marks a 501 as retryable or attaches retry guidance', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 501,
                    headers: new Headers({ 'Content-Type': 'application/json' }),
                    rawText: '{"code":"NOT_IMPLEMENTED","message":"Not implemented"}',
                    parsedBody: { code: 'NOT_IMPLEMENTED', message: 'Not implemented' },
                },
                { retryNextStep: { action: 'retry_request', argv: ['modem', 'topics', 'list'] } },
            );
        } catch (caught) {
            error = caught;
        }
        const cliError = requireCliExit(error);
        expect(cliError.retryable).toBeUndefined();
        expect(cliError.nextStep).toBeUndefined();
        expect(cliError.exitCode).toBe(1);
    });

    it('omits opaque error bodies and carries only digest metadata', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 429,
                    headers: new Headers({
                        'Retry-After': '10',
                        'Request-Id': 'req_1',
                        'Content-Type': 'text/plain; reflected=super-secret',
                    }),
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
            safeDetails: expect.objectContaining({ body_omitted: true, byte_count: 17 }),
            nextStep: undefined,
        });
        expect(JSON.stringify(requireCliExit(error).safeDetails)).not.toContain('super-secret');
        expect(requireCliExit(error).safeDetails).toMatchObject({ content_type: 'text/plain' });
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

        // A 401 is the public rejected-credential state, so the code is normalized and the reason is named
        // beside the response's own safe details rather than replacing them.
        expect(error).toMatchObject({ message: 'Bearer [REDACTED]', code: 'CLI_AUTH_REQUIRED' });
        expect(requireCliExit(error).safeDetails).toEqual({
            reason: 'rejected',
            code: 'REJECTED',
            message: 'Bearer [REDACTED]',
        });
        expect(JSON.stringify(requireCliExit(error).safeDetails)).not.toContain('modem_test_key');
    });

    it('names the rejected reason beside an opaque 401 body without discarding its safe summary', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 401,
                    headers: new Headers({ 'Content-Type': 'text/plain' }),
                    rawText: 'denied modem_test_key',
                    parsedBody: undefined,
                },
                { secrets: ['modem_test_key'] },
            );
        } catch (caught) {
            error = caught;
        }

        expect(requireCliExit(error).safeDetails).toMatchObject({ reason: 'rejected', content_type: 'text/plain' });
        expect(JSON.stringify(requireCliExit(error).safeDetails)).not.toContain('modem_test_key');
    });

    it('reports the rejected reason for a 401 that carries no body at all', () => {
        let error: unknown;
        try {
            classifyApiResponse({ status: 401, headers: new Headers(), rawText: '', parsedBody: undefined }, {});
        } catch (caught) {
            error = caught;
        }

        expect(requireCliExit(error).safeDetails).toEqual({ reason: 'rejected' });
    });

    it('never lets a 401 body redefine the CLI credential reason', () => {
        let error: unknown;
        const rawText = '{"reason":"missing","code":"REJECTED"}';
        try {
            classifyApiResponse(
                {
                    status: 401,
                    headers: new Headers({ 'Content-Type': 'application/json' }),
                    rawText,
                    parsedBody: JSON.parse(rawText),
                },
                {},
            );
        } catch (caught) {
            error = caught;
        }

        expect(requireCliExit(error).safeDetails).toMatchObject({ reason: 'rejected' });
    });

    it('bounds a large typed API error envelope while retaining early safe issues and explicitly truncating the rest', () => {
        const knownSecret = 'large-error-sensitive-value';
        const fieldErrors = {
            password: ['credential-value-that-is-not-a-known-secret'],
            [`known_${knownSecret}`]: [`known issue ${knownSecret}`],
            ...Object.fromEntries(
                Array.from({ length: 2_500 }, (_, index) => [
                    `field_${index}`,
                    [
                        `issue ${index} a ${'x'.repeat(400)}`,
                        `issue ${index} b ${'x'.repeat(400)}`,
                        `issue ${index} c ${'x'.repeat(400)}`,
                        `issue ${index} d ${'x'.repeat(400)}`,
                    ],
                ]),
            ),
        };
        const parsedBody = {
            code: `LARGE_${knownSecret}_ERROR`,
            message: `Large validation failure ${knownSecret}`,
            data: {
                fieldErrors,
                formErrors: [`form issue ${knownSecret}`],
            },
        };
        const rawText = JSON.stringify(parsedBody);
        let error: unknown;

        try {
            classifyApiResponse(
                {
                    status: 422,
                    headers: new Headers({ 'Content-Type': 'application/json' }),
                    rawText,
                    parsedBody,
                },
                { secrets: [knownSecret] },
            );
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            code: 'LARGE_[REDACTED]_ERROR',
            message: 'Large validation failure [REDACTED]',
            safeDetails: expect.objectContaining({ body_omitted: true, omission_reason: 'safe_error_body_limit' }),
            fieldIssues: expect.arrayContaining([
                { path: '/password', message: '[REDACTED]', code: 'server_validation' },
                { path: '/known_[REDACTED]', message: 'known issue [REDACTED]', code: 'server_validation' },
                expect.objectContaining({
                    path: '/field_0',
                    message: expect.stringContaining('issue 0 a'),
                    code: 'server_validation',
                }),
                { path: '/', message: 'Additional server validation issues were omitted', code: 'server_validation_truncated' },
            ]),
        } satisfies Partial<CliExit>);
        const serializedError = JSON.stringify(error);
        const cliError = requireCliExit(error);
        const failurePayload = JSON.stringify(createCliFailureEnvelope(cliError));
        const retainedFieldIssues = cliError.fieldIssues;
        const approximateRetainedBytes = retainedFieldIssues.reduce(
            (byteCount, issue) =>
                byteCount + Buffer.byteLength(issue.path) + Buffer.byteLength(issue.message) + Buffer.byteLength(issue.code ?? ''),
            0,
        );
        expect(retainedFieldIssues.length).toBeLessThan(100);
        expect(approximateRetainedBytes).toBeLessThanOrEqual(16_384);
        expect(Buffer.byteLength(failurePayload)).toBeLessThan(40_000);
        expect(serializedError).not.toContain(knownSecret);
        expect(serializedError).not.toContain('credential-value-that-is-not-a-known-secret');
        expect(failurePayload).not.toContain(knownSecret);
        expect(failurePayload).not.toContain('credential-value-that-is-not-a-known-secret');
    });

    it('streams a successful response to a reserved writer up to the configured byte cap', async () => {
        const chunks: Uint8Array[] = [];
        const response = await sendApiRequest(
            async () => new Response('1234567890'),
            new URL('https://api.test/v1/export'),
            {},
            {
                maximumSuccessfulBodyBytes: 10,
                successfulBodyWriter: async (chunk) => {
                    chunks.push(chunk.slice());
                },
            },
        );

        expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')).toBe('1234567890');
        expect(response.rawText).toBe('');
        expect(response.parsedBody).toBeUndefined();
    });

    it('keeps non-success streamed-output responses at the 16 MiB in-memory cap without invoking the sink', async () => {
        class ReportedOversizedFailureChunk extends Uint8Array {
            override get byteLength(): number {
                return MAX_HTTP_RESPONSE_BODY_BYTES + 1;
            }
        }

        let writerCalls = 0;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new ReportedOversizedFailureChunk([65]));
            },
        });

        await expect(
            sendApiRequest(
                async () => new Response(body, { status: 500 }),
                new URL('https://api.test/v1/export'),
                {},
                {
                    maximumSuccessfulBodyBytes: MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
                    successfulBodyWriter: async () => {
                        writerCalls += 1;
                    },
                },
            ),
        ).rejects.toMatchObject({
            code: 'CLI_HTTP_RESPONSE_TOO_LARGE',
            safeDetails: { maximum_body_bytes: MAX_HTTP_RESPONSE_BODY_BYTES },
        });
        expect(writerCalls).toBe(0);
    });

    it('defines a separate 1 GiB public cap for streamed response bodies', () => {
        expect(MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES).toBe(1024 * 1024 * 1024);
    });

    it('cancels a multi-chunk streamed response before writing the overflowing chunk', async () => {
        const encoder = new TextEncoder();
        const sourceChunks = [encoder.encode('12'), encoder.encode('345')];
        const writtenChunks: Uint8Array[] = [];
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                const chunk = sourceChunks.shift();
                if (chunk !== undefined) controller.enqueue(chunk);
            },
            cancel() {
                cancelled = true;
            },
        });

        await expect(
            sendApiRequest(
                async () => new Response(body),
                new URL('https://api.test/v1/export'),
                {},
                {
                    maximumSuccessfulBodyBytes: 4,
                    successfulBodyWriter: async (chunk) => {
                        writtenChunks.push(chunk.slice());
                    },
                },
            ),
        ).rejects.toMatchObject({
            code: 'CLI_HTTP_RESPONSE_TOO_LARGE',
            safeDetails: { maximum_body_bytes: 4 },
        });
        expect(Buffer.concat(writtenChunks.map((chunk) => Buffer.from(chunk))).toString('utf8')).toBe('12');
        expect(cancelled).toBe(true);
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
            nextStep: expect.objectContaining({ action: 'retry_request' }),
        } satisfies Partial<CliExit>);
        expect(requireCliExit(error).message).not.toContain('secret-token');
    });

    it('redacts and byte-bounds response metadata', () => {
        const knownSecret = 'stored-credential-reflection';
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 429,
                    headers: new Headers({
                        'Retry-After': `prefix-${knownSecret}-${'a'.repeat(2_000)}`,
                        'Request-Id': `request-${knownSecret}-${'b'.repeat(2_000)}`,
                    }),
                    rawText: '',
                    parsedBody: undefined,
                },
                { secrets: [knownSecret] },
            );
        } catch (caught) {
            error = caught;
        }

        const cliError = requireCliExit(error);
        expect(cliError.retryAfter).toContain('[REDACTED]');
        expect(cliError.requestId).toContain('[REDACTED]');
        expect(Buffer.byteLength(cliError.retryAfter ?? '')).toBeLessThanOrEqual(1_024);
        expect(Buffer.byteLength(cliError.requestId ?? '')).toBeLessThanOrEqual(1_024);
        expect(JSON.stringify(cliError)).not.toContain(knownSecret);
    });

    it('retains Retry-After metadata without emitting a sleep action', () => {
        const excessiveDelay = '999999';
        let error: unknown;
        try {
            classifyApiResponse({
                status: 429,
                headers: new Headers({ 'Retry-After': excessiveDelay }),
                rawText: '',
                parsedBody: undefined,
            });
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({ retryAfter: excessiveDelay, nextStep: undefined });
    });

    it('prefers authentication over contextual or retry recovery for a 401', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 401,
                    headers: new Headers(),
                    rawText: '',
                    parsedBody: undefined,
                },
                {
                    nextStep: { action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'update'] },
                    retryNextStep: { action: 'retry_request', argv: ['modem', 'topics', 'update', 'topic-1'] },
                },
            );
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login'] },
        } satisfies Partial<CliExit>);
    });
});
