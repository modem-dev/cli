import { createHash } from 'node:crypto';
import { createModemCliCommand } from './api-command.ts';
import { CliExit } from './cli-errors.ts';
import { createTestCliIo } from './test-cli-io.ts';

describe('modem artifact read', () => {
    it('returns bounded content, full-file integrity, and an executable continuation', async () => {
        const contents = '{"records":[1,2,3,4]}';
        const sha256 = createHash('sha256').update(contents).digest('hex');
        const io = createTestCliIo({ files: { 'result.json': contents } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'artifact',
            'read',
            'result.json',
            '--max-bytes',
            '8',
            '--cursor',
            '0',
            '--sha256',
            sha256,
            '--format',
            'json',
        ]);

        const result = JSON.parse(io.stdout.join('')) as {
            artifact: { sha256: string; hash_valid: boolean };
            chunk: { content: string; byte_count: number; next_cursor: number; complete: boolean };
            next_steps: { argv: string[] }[];
        };
        expect(result.artifact).toMatchObject({ sha256, hash_valid: true });
        expect(result.chunk).toEqual({ cursor: 0, content: '{"record', byte_count: 8, next_cursor: 8, complete: false });
        expect(result.next_steps[0]?.argv).toEqual(
            expect.arrayContaining(['modem', 'artifact', 'read', '/workspace/result.json', '--cursor', '8', '--sha256', sha256]),
        );
    });

    it('fails closed on a mismatched hash and a symlink target', async () => {
        const io = createTestCliIo({ files: { 'result.json': '{"ok":true}' } });
        await io.symlinkDirectory('result.json', '/workspace/result-link.json');
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await expect(
            command.parseAsync(['node', 'modem', 'artifact', 'read', 'result.json', '--sha256', '0'.repeat(64), '--format', 'json']),
        ).rejects.toMatchObject({ code: 'CLI_ARTIFACT_HASH_MISMATCH' } satisfies Partial<CliExit>);
        await expect(
            command.parseAsync(['node', 'modem', 'artifact', 'read', 'result-link.json', '--format', 'json']),
        ).rejects.toMatchObject({ code: 'CLI_ARTIFACT_SYMLINK_REJECTED' } satisfies Partial<CliExit>);
    });
});
