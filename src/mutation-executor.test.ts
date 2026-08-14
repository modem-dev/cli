import { CliExit } from './cli-errors.ts';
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

    it('records an applied outcome when local output fails after a successful response', () => {
        const outputError = new CliExit('output failed', 1, { code: 'CLI_OUTPUT_WRITE_FAILED' });
        const wrapped = createAppliedMutationOutputFailure(
            outputError,
            { status: 201, headers: new Headers(), rawText: '{}', parsedBody: {} },
            'same-key',
            retryStep,
        );

        expect(wrapped).toMatchObject({
            idempotencyKey: 'same-key',
            safeDetails: { request_outcome: 'applied', request_status: 201, idempotency_key: 'same-key' },
            nextSteps: [retryStep],
        });
    });
});
