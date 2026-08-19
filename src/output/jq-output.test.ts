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
                args: ['--', '.data[]'],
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

    it('does not expose jq stderr or the expression when jq fails', async () => {
        const expression = 'error("private-expression")';
        const io = createTestCliIo({
            runCommand: () => ({ code: 5, stdout: '', stderr: 'jq reflected private response data' }),
        });

        const error = await projectCliSuccessWithJq(io, createCliSuccessEnvelope({ private: 'response' }), expression).then(
            () => undefined,
            (cause: unknown) => cause,
        );
        expect(error).toMatchObject({ code: 'CLI_JQ_FAILED', safeDetails: { jq_exit_code: 5 } });
        expect(JSON.stringify(error)).not.toContain('private-expression');
        expect(JSON.stringify(error)).not.toContain('private response data');
    });
});
