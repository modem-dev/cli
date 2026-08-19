import { CliExit } from '../core/cli-errors.ts';
import { createCliFailureEnvelope } from '../output/cli-output.ts';
import { createAppliedMutationOutputFailure, executeIdempotentMutation } from './mutation-executor.ts';

const retryStep = {
    action: 'retry_request',
    argv: ['modem', 'api', 'POST', '/', '--idempotency-key', 'same-key'],
} as const;

describe('idempotent mutation executor', () => {
    it('preserves the same key and executable step after an ambiguous transport failure', async () => {
        const error = await executeIdempotentMutation({
            fetchImplementation: async () => {
                throw new Error('socket closed');
            },
            url: new URL('https://api.test/v1/topics'),
            init: { method: 'POST' },
            secrets: [],
            idempotencyKey: 'same-key',
            retryStep,
        }).then(
            () => undefined,
            (cause: unknown) => cause,
        );

        expect(error).toMatchObject({
            code: 'CLI_NETWORK_REQUEST_FAILED',
            idempotencyKey: 'same-key',
            safeDetails: { request_outcome: 'unknown', idempotency_key: 'same-key' },
            nextSteps: [retryStep],
        });
    });

    it('returns an exact-secret-redacted successful mutation response', async () => {
        const secret = 'successful-mutation-secret';
        const response = await executeIdempotentMutation({
            fetchImplementation: async () =>
                Response.json(
                    { echoed: secret },
                    {
                        status: 201,
                        headers: {
                            'Request-Id': `request-${secret}`,
                            'Retry-After': `retry-${secret}`,
                        },
                    },
                ),
            url: new URL('https://api.test/v1/topics'),
            init: { method: 'POST' },
            secrets: [secret],
            idempotencyKey: 'same-key',
            retryStep,
        });

        expect(response.parsedBody).toEqual({ echoed: '[REDACTED]' });
        expect(response.rawText).not.toContain(secret);
        expect(response.headers.get('request-id')).toBe('request-[REDACTED]');
        expect(response.headers.get('retry-after')).toBe('retry-[REDACTED]');
    });

    it('records an applied outcome when local output fails after a successful response', () => {
        const outputError = new CliExit('output failed', 1, { code: 'CLI_OUTPUT_WRITE_FAILED' });
        const wrapped = createAppliedMutationOutputFailure(
            outputError,
            {
                status: 201,
                headers: new Headers({ 'Request-Id': 'req_applied', 'Retry-After': '5' }),
                rawText: '{}',
                parsedBody: {},
            },
            'same-key',
            retryStep,
        );

        expect(wrapped).toMatchObject({
            status: 201,
            requestId: 'req_applied',
            retryAfter: '5',
            idempotencyKey: 'same-key',
            safeDetails: { request_outcome: 'applied', request_status: 201, idempotency_key: 'same-key' },
            nextSteps: [retryStep],
        });
        expect(wrapped).toBeInstanceOf(CliExit);
        if (!(wrapped instanceof CliExit)) throw new Error('Expected applied mutation output failure to be a CliExit');
        expect(createCliFailureEnvelope(wrapped).meta).toEqual({
            status: 201,
            request_id: 'req_applied',
            retry_after: '5',
        });
    });
});
