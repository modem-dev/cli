import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProcessCliIo } from './cli-output.ts';
import { assertCommandOutputWritable, reserveRawCommandOutput } from './command-output.ts';

interface ShortWriteFileHandlePrototype {
    write(
        buffer: Uint8Array,
        offset?: number | null,
        length?: number | null,
        position?: number | null,
    ): Promise<{ bytesWritten: number; buffer: Uint8Array }>;
}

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

    it('reserves real raw output at mode 0600, removes aborts, and persists every short-write byte', async () => {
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
            const probeHandle = await open(completedPath, 'r');
            const fileHandlePrototype: ShortWriteFileHandlePrototype = Object.getPrototypeOf(probeHandle);
            const originalWrite = fileHandlePrototype.write;
            await probeHandle.close();
            let shortWriteCallCount = 0;
            const writeSpy = vi.spyOn(fileHandlePrototype, 'write').mockImplementation(async function (
                this: typeof probeHandle,
                buffer: Uint8Array,
                offset?: number | null,
                length?: number | null,
                position?: number | null,
            ) {
                shortWriteCallCount += 1;
                const bufferOffset = offset ?? 0;
                const requestedLength = length ?? buffer.byteLength - bufferOffset;
                return originalWrite.call(this, buffer, bufferOffset, Math.min(requestedLength, 2), position);
            });
            const firstChunk = new Uint8Array([0x00, 0x66, 0x69, 0x72, 0x73, 0x74, 0x80]);
            const secondChunk = new Uint8Array([0x2d, 0x73, 0x65, 0x63, 0x6f, 0x6e, 0x64, 0xff]);
            const expectedContents = Buffer.concat([Buffer.from(firstChunk), Buffer.from(secondChunk)]);
            try {
                await completed.write(firstChunk);
                await completed.write(secondChunk);
                await completed.complete({ status: 200, headers: new Headers(), rawText: '', parsedBody: undefined });
            } finally {
                writeSpy.mockRestore();
                await completed.abort();
            }

            expect(shortWriteCallCount).toBeGreaterThan(2);
            expect((await stat(completedPath)).mode & 0o777).toBe(0o600);
            expect(await readFile(completedPath)).toEqual(expectedContents);
            expect(JSON.parse(stdout.join(''))).toMatchObject({
                path: completedPath,
                format: 'raw',
                byte_count: expectedContents.byteLength,
                sha256: createHash('sha256').update(expectedContents).digest('hex'),
                next_steps: [{ argv: expect.arrayContaining(['--artifact-format', 'raw']) }],
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
