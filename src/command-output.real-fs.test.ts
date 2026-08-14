import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProcessCliIo } from './cli-output.ts';
import { assertCommandOutputWritable, reserveRawCommandOutput } from './command-output.ts';

describe('real filesystem command output containment', () => {
    it('rejects an output path beneath a detectable symlink or junction parent', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-output-parent-'));
        const realParent = path.join(root, 'real-parent');
        const linkedParent = path.join(root, 'linked-parent');
        await mkdir(path.join(realParent, 'nested'), { recursive: true });
        await symlink(realParent, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
        const io = createProcessCliIo(() => undefined);

        try {
            await expect(assertCommandOutputWritable(io, path.join(linkedParent, 'nested', 'result.json'))).rejects.toMatchObject({
                code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('allows an ordinary descendant through the trusted POSIX /tmp platform alias', async () => {
        if (process.platform === 'win32') return;
        const root = await mkdtemp('/tmp/modem-output-alias-');
        const io = createProcessCliIo(() => undefined);
        try {
            await expect(assertCommandOutputWritable(io, path.join(root, 'result.json'))).resolves.toBeUndefined();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('reserves real raw output at mode 0600, removes aborts, and receipts completed bytes', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-output-reservation-'));
        const stdout: string[] = [];
        const baseIo = createProcessCliIo(() => undefined);
        const io = { ...baseIo, writeStdout: (text: string) => stdout.push(text), writeStderr: () => undefined };
        try {
            const abortedPath = path.join(root, 'aborted.raw');
            const aborted = await reserveRawCommandOutput(io, abortedPath);
            expect((await stat(abortedPath)).mode & 0o777).toBe(0o600);
            await aborted.abort();
            await expect(stat(abortedPath)).rejects.toMatchObject({ code: 'ENOENT' });

            const completedPath = path.join(root, 'completed.raw');
            const completed = await reserveRawCommandOutput(io, completedPath);
            await completed.write(new TextEncoder().encode('first'));
            await completed.write(new TextEncoder().encode('-second'));
            await completed.complete({ status: 200, headers: new Headers(), rawText: '', parsedBody: undefined });

            expect((await stat(completedPath)).mode & 0o777).toBe(0o600);
            expect(await readFile(completedPath, 'utf8')).toBe('first-second');
            expect(JSON.parse(stdout.join(''))).toMatchObject({
                path: completedPath,
                byte_count: 12,
                sha256: createHash('sha256').update('first-second').digest('hex'),
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
