import { createTestCliIo } from '../core/test-cli-io.ts';
import { createCliSuccessEnvelope } from './cli-output.ts';
import { projectCliSuccessWithJq } from './jq-output.ts';

describe('jq success projection', () => {
    it('passes the complete success envelope through stdin without a shell', async () => {
        const io = createTestCliIo({
            env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', SECRET_TOKEN: 'must-not-reach-jq' },
            runCommand: () => ({ code: 0, stdout: '{"id":"topic-1"}\n', stderr: '' }),
        });
        const envelope = createCliSuccessEnvelope([{ id: 'topic-1' }], { status: 200 });

        await expect(projectCliSuccessWithJq(io, envelope, '.data[]')).resolves.toBe('{"id":"topic-1"}\n');
        expect(io.commands).toEqual([
            {
                command: 'jq',
                args: [' .data[]'],
                stdin: JSON.stringify(envelope),
                env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
            },
        ]);
    });

    it('reports a missing system jq executable with a stable failure code', async () => {
        const io = createTestCliIo();

        await expect(projectCliSuccessWithJq(io, createCliSuccessEnvelope(null), '.data')).rejects.toMatchObject({
            code: 'CLI_JQ_NOT_FOUND',
        });
    });

    it.each(['.data', '-1', '--arg', '. as $x | $x'])('passes %j as one argument no jq version reads as an option', async (expression) => {
        const io = createTestCliIo({ runCommand: () => ({ code: 0, stdout: '1\n', stderr: '' }) });

        await projectCliSuccessWithJq(io, createCliSuccessEnvelope(null), expression);

        expect(io.commands[0]?.args).toEqual([` ${expression}`]);
    });

    it('reports a jq that exists but cannot be started like one that is missing', async () => {
        const refused = createTestCliIo({
            runCommand: () => ({ code: null, stdout: '', stderr: '', termination: 'spawn_error', errorCode: 'EACCES' }),
        });
        const throwing = {
            ...createTestCliIo(),
            // How Node reports an executable built for another architecture.
            runCommand: () => Promise.reject(new Error('spawn Unknown system error -86')),
        };

        for (const io of [refused, throwing]) {
            await expect(projectCliSuccessWithJq(io, createCliSuccessEnvelope(null), '.data')).rejects.toMatchObject({
                code: 'CLI_JQ_NOT_FOUND',
                message: 'The system jq executable could not be run',
            });
        }
    });

    it('surfaces a control-escaped jq stderr excerpt when jq fails', async () => {
        const io = createTestCliIo({
            runCommand: () => ({
                code: 5,
                stdout: '',
                stderr: 'jq: error (at <stdin>:0): Cannot index array with "resource"\x1b[31m\n',
            }),
        });

        const error = await projectCliSuccessWithJq(io, createCliSuccessEnvelope({ private: 'response' }), '.data[]').then(
            () => undefined,
            (cause: unknown) => cause,
        );
        expect(error).toMatchObject({
            code: 'CLI_JQ_FAILED',
            safeDetails: {
                jq_exit_code: 5,
                jq_stderr: 'jq: error (at <stdin>:0): Cannot index array with "resource"\\u001b[31m',
            },
        });
    });

    it('bounds a long jq stderr excerpt and marks the truncation', async () => {
        const io = createTestCliIo({
            runCommand: () => ({ code: 5, stdout: '', stderr: 'x'.repeat(10_000) }),
        });

        const error = await projectCliSuccessWithJq(io, createCliSuccessEnvelope(null), '.data').then(
            () => undefined,
            (cause: unknown) => cause,
        );
        expect(error).toMatchObject({
            code: 'CLI_JQ_FAILED',
            safeDetails: { jq_exit_code: 5, jq_stderr: 'x'.repeat(2_048), jq_stderr_truncated: true },
        });
    });

    it('bounds the stderr excerpt by UTF-8 bytes without splitting a code point', async () => {
        // 700 three-byte characters is 2100 bytes; the 2048-byte budget fits exactly 682 of them.
        const io = createTestCliIo({
            runCommand: () => ({ code: 5, stdout: '', stderr: '€'.repeat(700) }),
        });

        const error = await projectCliSuccessWithJq(io, createCliSuccessEnvelope(null), '.data').then(
            () => undefined,
            (cause: unknown) => cause,
        );
        expect(error).toMatchObject({
            code: 'CLI_JQ_FAILED',
            safeDetails: { jq_exit_code: 5, jq_stderr: '€'.repeat(682), jq_stderr_truncated: true },
        });
    });

    it('omits the stderr detail when jq fails silently', async () => {
        const io = createTestCliIo({
            runCommand: () => ({ code: 5, stdout: '', stderr: '  \n' }),
        });

        const error = await projectCliSuccessWithJq(io, createCliSuccessEnvelope(null), '.data').then(
            () => undefined,
            (cause: unknown) => cause,
        );
        expect(error).toMatchObject({ code: 'CLI_JQ_FAILED', safeDetails: { jq_exit_code: 5 } });
        expect(JSON.stringify(error)).not.toContain('jq_stderr');
    });
});
