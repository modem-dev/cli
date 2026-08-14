import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createModemCliCommand } from './api-command.ts';
import { CliExit } from './cli-errors.ts';
import { createProcessCliIo } from './cli-output.ts';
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

    it('returns a digest and chunk from the same real-file read pass', async () => {
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-read-pass-'));
        const artifactPath = path.join(temporaryDirectory, 'result.json');
        const originalContents = '{"state":"original"}';
        const replacementContents = '{"state":"replaced"}';
        const originalSha256 = createHash('sha256').update(originalContents).digest('hex');
        await writeFile(artifactPath, originalContents);
        const fixedTimestamp = new Date('2020-01-01T00:00:00.000Z');
        await utimes(artifactPath, fixedTimestamp, fixedTimestamp);
        const initialStats = await stat(artifactPath);
        const probeHandle = await open(artifactPath, 'r');
        const fileHandlePrototype = Object.getPrototypeOf(probeHandle) as {
            read: (...arguments_: readonly unknown[]) => Promise<unknown>;
        };
        await probeHandle.close();
        const originalRead = fileHandlePrototype.read;
        let replacedAfterHashPass = false;
        fileHandlePrototype.read = async function readArtifactChunkAfterHash(...arguments_: readonly unknown[]): Promise<unknown> {
            if (!replacedAfterHashPass && arguments_[2] === originalContents.length) {
                replacedAfterHashPass = true;
                await writeFile(artifactPath, replacementContents);
                await utimes(artifactPath, initialStats.atime, initialStats.mtime);
            }
            return Reflect.apply(originalRead, this, [...arguments_]);
        };

        const stdout: string[] = [];
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, writeStdout: (text: string) => stdout.push(text) };
        try {
            await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'artifact',
                'read',
                artifactPath,
                '--max-bytes',
                '20',
                '--format',
                'json',
            ]);

            const result = JSON.parse(stdout.join('')) as { artifact: { sha256: string }; chunk: { content: string } };
            expect(replacedAfterHashPass).toBe(false);
            expect(result.artifact.sha256).toBe(originalSha256);
            expect(result.chunk.content).toBe(originalContents);
        } finally {
            fileHandlePrototype.read = originalRead;
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });
});
