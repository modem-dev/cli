import { CliExit, mapHttpStatusToExitCode } from '../core/cli-errors.ts';
import { createCliFailureEnvelope } from '../output/cli-output.ts';
import { parseDecodedJsonText } from '../safety/secret-redaction.ts';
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
        const rawText = JSON.stringify({ value: knownSecret, password: 'server-value' });
        const response = classifyApiResponse(
            {
                status: 200,
                headers: new Headers({
                    'Content-Type': `Application/Json; reflected=${knownSecret}`,
                    'Request-Id': `request-${knownSecret}`,
                    'Retry-After': `retry-${knownSecret}`,
                }),
                rawText,
                parsedBody: parseDecodedJsonText(rawText),
            },
            { secrets: [knownSecret] },
        );

        expect(response.parsedBody).toEqual({ value: '[REDACTED]', password: 'server-value' });
        expect(response.rawText).toBe('{"value":"[REDACTED]","password":"server-value"}');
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

    it('never marks a 501 as retryable or attaches an idempotency key', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 501,
                    headers: new Headers({ 'Content-Type': 'application/json' }),
                    rawText: '{"code":"NOT_IMPLEMENTED","message":"Not implemented"}',
                    parsedBody: { code: 'NOT_IMPLEMENTED', message: 'Not implemented' },
                },
                { idempotencyKey: 'retry-key' },
            );
        } catch (caught) {
            error = caught;
        }
        const cliError = requireCliExit(error);
        expect(cliError.retryable).toBeUndefined();
        expect(cliError.idempotencyKey).toBeUndefined();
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
                    parsedBody: parseDecodedJsonText(rawText),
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
                    parsedBody: parseDecodedJsonText(rawText),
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
            password: ['is too short'],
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
                { path: '/password', message: 'is too short', code: 'server_validation' },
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
        expect(failurePayload).not.toContain(knownSecret);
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

    it('asks for a sign-in after a 401, without an idempotency key', () => {
        let error: unknown;
        try {
            classifyApiResponse(
                {
                    status: 401,
                    headers: new Headers(),
                    rawText: '',
                    parsedBody: undefined,
                },
                { idempotencyKey: 'retry-key' },
            );
        } catch (caught) {
            error = caught;
        }

        expect(error).toMatchObject({
            idempotencyKey: undefined,
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login'] },
        } satisfies Partial<CliExit>);
    });
});

describe('what a failed response becomes', () => {
    const fail = (status: number, body: string, contentType = 'application/json'): CliExit => {
        const headers = new Headers({ 'content-type': contentType });
        try {
            classifyApiResponse({ status, headers, rawText: body, parsedBody: parseApiResponseBody(headers, body) });
        } catch (cause) {
            return requireCliExit(cause);
        }
        throw new Error('Expected a failure');
    };

    it.each([
        [408, true],
        [429, true],
        [500, true],
        [501, undefined],
        [503, true],
        [400, undefined],
        [409, undefined],
    ])('%i: retryable %s', (status, retryable) => {
        expect(fail(status, '{"message":"no"}').retryable).toBe(retryable);
    });

    it('keeps a refused credential’s JSON body that is not an object under `body`', () => {
        expect(fail(401, '["nope"]').safeDetails).toEqual({ body: ['nope'], reason: 'rejected' });
    });

    it('reports form-level issues at the root and every field’s message as the server wrote it', () => {
        const body = JSON.stringify({
            code: 'BAD_REQUEST',
            message: 'Input validation failed',
            data: {
                fieldErrors: { title: ['is required'], apiKey: ['sk_live_value is invalid'] },
                formErrors: ['Give a title or an owner'],
            },
        });

        expect(fail(400, body).fieldIssues).toEqual([
            { path: '/title', message: 'is required', code: 'server_validation' },
            { path: '/apiKey', message: 'sk_live_value is invalid', code: 'server_validation' },
            { path: '/', message: 'Give a title or an owner', code: 'server_validation' },
        ]);
    });

    it.each([
        ['a null data field', 'NOT_FOUND', { code: 'NOT_FOUND', message: 'Company 1 not found', data: null }],
        ['a numeric code', 'HTTP_404', { code: 404, message: 'Company 1 not found' }],
        ['malformed field errors', 'HTTP_404', { message: 'Company 1 not found', data: { fieldErrors: { a: 'no' }, formErrors: 3 } }],
    ])('keeps the server’s message beside %s', (_name, expectedCode, body) => {
        const failure = fail(404, JSON.stringify(body));

        expect(failure.message).toBe('Company 1 not found');
        expect(failure.code).toBe(expectedCode);
        expect(failure.fieldIssues).toEqual([]);
    });

    it('keeps the field errors that can be read beside one that cannot', () => {
        const body = { data: { fieldErrors: { title: ['is required'], owner: 7 }, formErrors: ['Nothing to change'] } };

        expect(fail(400, JSON.stringify(body)).fieldIssues).toEqual([
            { path: '/title', message: 'is required', code: 'server_validation' },
            { path: '/', message: 'Nothing to change', code: 'server_validation' },
        ]);
    });

    it('summarizes an error body nested too deeply to render', () => {
        const failure = fail(500, `${'['.repeat(5_000)}${']'.repeat(5_000)}`);

        expect(failure.safeDetails).toMatchObject({ body_omitted: true, byte_count: 10_000, omission_reason: 'safe_error_body_limit' });
    });

    it('does not trust a body that says JSON and is not', () => {
        const failure = fail(502, '<html>gateway</html>');

        expect(failure.code).toBe('HTTP_502');
        expect(failure.message).toBe('API request failed with status 502');
        expect(JSON.stringify(failure.safeDetails)).not.toContain('gateway');
    });
});

describe('a body that never finishes', () => {
    const url = new URL('https://api.test/v1/topics');
    /** Sends one chunk, then nothing. */
    const stalled = () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(Buffer.from('{')) }));

    it.each([
        ['idle', { bodyIdleTimeoutMs: 10 }, 'CLI_HTTP_BODY_TIMEOUT'],
        ['past the total deadline', { bodyTotalTimeoutMs: 10 }, 'CLI_HTTP_BODY_TOTAL_TIMEOUT'],
    ])('is given up when %s, whether it is kept or streamed', async (_name, limits, code) => {
        await expect(sendApiRequest(async () => stalled(), url, {}, { ...limits, retryableTransportFailure: true })).rejects.toMatchObject({
            code,
            retryable: true,
        });
        await expect(
            sendApiRequest(async () => stalled(), url, {}, { ...limits, successfulBodyWriter: async () => undefined }),
        ).rejects.toMatchObject({ code, retryable: false });
    });

    it('is a read failure, not an empty answer, when the connection breaks', async () => {
        const broken = new Response(new ReadableStream({ pull: (controller) => controller.error(new Error('ECONNRESET')) }));

        await expect(sendApiRequest(async () => broken, url, {})).rejects.toMatchObject({ code: 'CLI_NETWORK_RESPONSE_READ_FAILED' });
    });

    it('is not requested at all once the caller has aborted', async () => {
        const signals: (AbortSignal | null | undefined)[] = [];

        await expect(
            sendApiRequest(
                async (_input, init) => {
                    signals.push(init?.signal);
                    init?.signal?.throwIfAborted();
                    return new Response('{}');
                },
                url,
                { signal: AbortSignal.abort(new Error('stop')) },
            ),
        ).rejects.toMatchObject({ code: 'CLI_NETWORK_REQUEST_FAILED' });
        expect(signals[0]?.aborted).toBe(true);
    });
});

describe('the wait for response headers', () => {
    const url = new URL('https://api.test/v1/topics');
    const neverAnswer = () => new Promise<Response>(() => undefined);

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    /** Reports how a request ended, or that it is still waiting, once `milliseconds` have passed. */
    async function outcomeAfter(request: Promise<object>, milliseconds: number): Promise<object | 'waiting'> {
        let outcome: object | 'waiting' = 'waiting';
        void request.then(
            (response) => (outcome = response),
            (cause: Error) => (outcome = cause),
        );
        await vi.advanceTimersByTimeAsync(milliseconds);
        return outcome;
    }

    it.each([
        ['text', 'a'.repeat(15 * 1024 * 1024)],
        ['bytes', new Uint8Array(15 * 1024 * 1024)],
    ])('allows a large body of %s the time to upload, and still ends', async (_name, body) => {
        const request = sendApiRequest(neverAnswer, url, { method: 'POST', body });

        expect(await outcomeAfter(request, 200_000)).toBe('waiting');
        expect(await outcomeAfter(request, 70_000)).toMatchObject({
            code: 'CLI_HTTP_HEADER_TIMEOUT',
            safeDetails: { timeout_ms: 270_000 },
        });
    });

    it('starts when the session sends the request, not while it obtains a credential', async () => {
        const request = sendApiRequest(
            async (_input, _init, onAuthenticating) => {
                onAuthenticating?.(true);
                await new Promise((resolve) => setTimeout(resolve, 29_000));
                onAuthenticating?.(false);
                return neverAnswer();
            },
            url,
            {},
        );

        expect(await outcomeAfter(request, 58_000)).toBe('waiting');
        expect(await outcomeAfter(request, 1_000)).toMatchObject({ code: 'CLI_HTTP_HEADER_TIMEOUT', retryable: false });
    });

    it('names the credential when that is what took too long, and never sends the request afterwards', async () => {
        let isAbortedAtDispatch: boolean | undefined;
        const request = sendApiRequest(
            async (_input, init, onAuthenticating) => {
                onAuthenticating?.(true);
                await new Promise((resolve) => setTimeout(resolve, 190_000));
                onAuthenticating?.(false);
                isAbortedAtDispatch = init?.signal?.aborted;
                return new Response('{}');
            },
            url,
            {},
        );

        expect(await outcomeAfter(request, 180_000)).toMatchObject({
            code: 'CLI_CREDENTIAL_TIMEOUT',
            message: expect.not.stringContaining('response headers'),
            retryable: true,
        });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(isAbortedAtDispatch).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});
