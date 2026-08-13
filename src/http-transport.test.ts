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

    it('truncates safe error bodies on a UTF-8 code point boundary instead of splitting one', () => {
        // The 3-byte '€' (U+20AC) sits exactly on the 16_384-byte truncation cutoff, so a naive byte slice would
        // keep only its first byte and corrupt it into a replacement character on decode.
        const prefix = 'a'.repeat(16_383);
        const rawText = `${prefix}€${'b'.repeat(64)}`;
        let error: unknown;
        try {
            classifyApiResponse({
                status: 500,
                headers: new Headers(),
                rawText,
                parsedBody: undefined,
            });
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(CliExit);
        const safeBody = (error as CliExit).safeBody ?? '';
        expect(safeBody).not.toContain('�');
        expect(safeBody).toBe(`${prefix}…[truncated]`);
    });

    it('redacts secrets from error bodies and carries response metadata', () => {
        expect(() =>
            classifyApiResponse(
                {
                    status: 429,
                    headers: new Headers({ 'Retry-After': '10', 'Request-Id': 'req_1' }),
                    rawText: 'echo super-secret',
                    parsedBody: undefined,
                },
                { secrets: ['super-secret'] },
            ),
        ).toThrow(
            expect.objectContaining({
                exitCode: 5,
                retryAfter: '10',
                requestId: 'req_1',
                safeBody: 'echo [REDACTED]',
            }),
        );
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
            message: 'Slow down [REDACTED]',
            code: 'RATE_LIMITED',
            retryable: true,
            retryAfter: '7',
            idempotencyKey: 'retry-key',
            nextSteps: [expect.objectContaining({ action: 'retry_request' })],
        } satisfies Partial<CliExit>);
        expect((error as CliExit).message).not.toContain('secret-token');
    });
});
