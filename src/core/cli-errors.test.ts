import { createCliFailureEnvelope } from '../output/cli-output.ts';
import {
    CliExit,
    createAppliedLocalStateOutputFailure,
    mapHttpStatusToExitCode,
    preserveCliFailureRecovery,
    type CliExitCode,
} from './cli-errors.ts';

describe('exit codes', () => {
    it.each([
        [200, 0],
        [204, 0],
        [302, 1],
        [400, 3],
        [401, 2],
        [403, 3],
        [404, 4],
        [409, 3],
        [422, 3],
        [429, 5],
        [500, 1],
        [503, 1],
    ])('maps HTTP %i to exit %i', (status, exitCode) => {
        expect(mapHttpStatusToExitCode(status)).toBe(exitCode);
    });

    it.each<[CliExitCode, string]>([
        [1, 'CLI_OPERATION_FAILED'],
        [2, 'CLI_AUTH_REQUIRED'],
        [3, 'CLI_USAGE_ERROR'],
        [4, 'CLI_RESOURCE_NOT_FOUND'],
        [5, 'CLI_RATE_LIMITED'],
        [6, 'CLI_PENDING'],
    ])('gives a failure with exit %i and no code of its own the code %s', (exitCode, code) => {
        const envelope = createCliFailureEnvelope(new CliExit('It failed', exitCode));

        expect(envelope).toEqual({
            protocol_version: '1',
            ok: false,
            data: null,
            error: { code, message: 'It failed', retryable: false, details: {} },
            meta: {},
        });
    });
});

describe('a failure whose own output could not be written', () => {
    const writeFailure = new CliExit('CLI failure output could not be written', 1, { code: 'CLI_OUTPUT_WRITE_FAILED' });

    it('is reported as it is when the original carried nothing to recover', () => {
        const original = new CliExit('Topic not found', 4, { code: 'HTTP_404' });

        expect(preserveCliFailureRecovery(original, writeFailure)).toBe(writeFailure);
    });

    it.each(['linked', 'copied'] as const)('keeps that the skill was %s', (skillState) => {
        const original = createAppliedLocalStateOutputFailure(new CliExit('jq failed', 1, { code: 'CLI_JQ_FAILED' }), {
            local_state_outcome: 'applied',
            skill_state: skillState,
            path: '/work/.claude/skills/modem-cli',
        });

        expect(preserveCliFailureRecovery(original, writeFailure).safeDetails).toEqual({
            local_state_outcome: 'applied',
            skill_state: skillState,
            path: '/work/.claude/skills/modem-cli',
        });
    });

    it('collects what to do next from every failure in the chain, the outermost first', () => {
        const inner = new CliExit('Request failed', 5, {
            code: 'HTTP_429',
            requestId: 'req_inner',
            retryAfter: '7',
            retryable: true,
            idempotencyKey: 'key-1',
            safeDetails: { request_outcome: 'unknown', body_omitted: true },
        });
        const outer = new CliExit('Receipt failed', 1, {
            code: 'CLI_OUTPUT_WRITE_FAILED',
            requestId: 'req_outer',
            nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', 'topics'] },
            cause: inner,
        });

        expect(preserveCliFailureRecovery(outer, writeFailure)).toMatchObject({
            message: 'CLI failure output could not be written',
            code: 'CLI_OUTPUT_WRITE_FAILED',
            requestId: 'req_outer',
            retryAfter: '7',
            retryable: true,
            idempotencyKey: 'key-1',
            nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', 'topics'] },
            safeDetails: { request_outcome: 'unknown', body_omitted: true },
        });
    });

    it('never claims local state from a failure that is not this CLI’s own', () => {
        const cause = new TypeError('boom');

        expect(createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied' })).toBe(cause);
    });
});
