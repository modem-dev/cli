import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createProcessCliIo } from './cli-output.ts';
import {
    assertCommandOutputWritable,
    reserveRawCommandOutput,
    resolveModemCacheDirectory,
    writeBoundedCommandPayload,
} from './command-output.ts';

interface ShortWriteFileHandlePrototype {
    write(
        buffer: Uint8Array,
        offset?: number | null,
        length?: number | null,
        position?: number | null,
    ): Promise<{ bytesWritten: number; buffer: Uint8Array }>;
    sync(): Promise<void>;
}

const outputArtifactReceiptEnvelopeSchema = z.object({
    data: z.object({ artifact: z.object({ path: z.string(), sha256: z.string() }) }),
});

async function getTestFileHandlePrototype(probePath: string): Promise<ShortWriteFileHandlePrototype> {
    const probeHandle = await open(probePath, 'w');
    const prototype: ShortWriteFileHandlePrototype = Object.getPrototypeOf(probeHandle);
    await probeHandle.close();
    return prototype;
}

describe('real filesystem command output containment', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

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
        vi.stubEnv('TMPDIR', undefined);
        const io = createProcessCliIo(() => undefined);
        try {
            await expect(assertCommandOutputWritable(io, path.join(root, 'result.json'))).resolves.toBeUndefined();

            vi.stubEnv('TMPDIR', '.');
            vi.stubEnv('XDG_CACHE_HOME', '.cache');
            vi.stubEnv('HOME', 'relative-home');
            const fallbackDirectory = resolveModemCacheDirectory(io);
            expect(fallbackDirectory.startsWith('/tmp/')).toBe(true);
            expect(fallbackDirectory.startsWith(process.cwd())).toBe(false);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('publishes real raw output atomically at mode 0600 and persists every short-write byte', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-output-reservation-'));
        const originalUmask = process.umask(0o777);
        const stdout: string[] = [];
        const baseIo = createProcessCliIo(() => undefined);
        const io = { ...baseIo, writeStdout: (text: string) => stdout.push(text), writeStderr: () => undefined };
        try {
            const abortedPath = path.join(root, 'aborted.raw');
            const aborted = await reserveRawCommandOutput(io, abortedPath);
            await expect(stat(abortedPath)).rejects.toMatchObject({ code: 'ENOENT' });
            await aborted.abort();
            await expect(stat(abortedPath)).rejects.toMatchObject({ code: 'ENOENT' });

            const completedPath = path.join(root, 'completed.raw');
            const completed = await reserveRawCommandOutput(io, completedPath);
            await expect(stat(completedPath)).rejects.toMatchObject({ code: 'ENOENT' });
            const fileHandlePrototype = await getTestFileHandlePrototype(path.join(root, 'prototype-probe'));
            const originalWrite = fileHandlePrototype.write;
            let shortWriteCallCount = 0;
            const writeSpy = vi.spyOn(fileHandlePrototype, 'write').mockImplementation(async function (
                this: Awaited<ReturnType<typeof open>>,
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
                await completed.complete();
            } finally {
                writeSpy.mockRestore();
                await completed.abort();
            }

            expect(shortWriteCallCount).toBeGreaterThan(2);
            expect((await stat(completedPath)).mode & 0o777).toBe(0o600);
            expect(await readFile(completedPath)).toEqual(expectedContents);
            const receipt = JSON.parse(stdout.join(''));
            expect(receipt).toMatchObject({
                path: completedPath,
                format: 'raw',
                byte_count: expectedContents.byteLength,
                sha256: createHash('sha256').update(expectedContents).digest('hex'),
            });
            expect(receipt).not.toHaveProperty('next_steps');
        } finally {
            process.umask(originalUmask);
            await rm(root, { recursive: true, force: true });
        }
    });

    it('does not replace a raw output path created after reservation', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-output-race-'));
        const outputPath = path.join(root, 'result.raw');
        const io = createProcessCliIo(() => undefined);
        const reservation = await reserveRawCommandOutput(io, outputPath);
        try {
            await reservation.write(new TextEncoder().encode('response'));
            await writeFile(outputPath, 'competitor', { mode: 0o600 });

            await expect(reservation.complete()).rejects.toMatchObject({ code: 'CLI_OUTPUT_EXISTS' });
            expect(await readFile(outputPath, 'utf8')).toBe('competitor');
            expect((await readdir(root)).filter((entry) => entry.includes('.tmp-'))).toEqual([]);
        } finally {
            await reservation.abort();
            await rm(root, { recursive: true, force: true });
        }
    });

    it('refuses a staged raw file replaced before publication', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-output-staging-race-'));
        const outputPath = path.join(root, 'result.raw');
        const io = createProcessCliIo(() => undefined);
        const reservation = await reserveRawCommandOutput(io, outputPath);
        const fileHandlePrototype = await getTestFileHandlePrototype(path.join(root, 'prototype-probe'));
        const originalSync = fileHandlePrototype.sync;
        const syncSpy = vi.spyOn(fileHandlePrototype, 'sync').mockImplementation(async function (this: Awaited<ReturnType<typeof open>>) {
            await originalSync.call(this);
            const temporaryName = (await readdir(root)).find((entry) => entry.includes('.tmp-'));
            if (temporaryName === undefined) throw new Error('Expected a staged raw output file');
            const temporaryPath = path.join(root, temporaryName);
            await rm(temporaryPath);
            await writeFile(temporaryPath, 'attacker replacement', { mode: 0o644 });
        });
        try {
            await reservation.write(new TextEncoder().encode('authentic response'));

            await expect(reservation.complete()).rejects.toMatchObject({ code: 'CLI_OUTPUT_WRITE_FAILED' });
            await expect(stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
            expect((await readdir(root)).filter((entry) => entry.includes('.tmp-'))).toEqual([]);
        } finally {
            syncSpy.mockRestore();
            await reservation.abort();
            await rm(root, { recursive: true, force: true });
        }
    });

    it('reuses an identical content-addressed artifact at mode 0600', async () => {
        const home = await mkdtemp(path.join(tmpdir(), 'modem-output-home-'));
        await mkdir(path.join(home, '.cache', 'modem', 'artifacts'), { recursive: true });
        const originalUmask = process.umask(0o777);
        const stdout: string[] = [];
        vi.stubEnv('HOME', home);
        vi.stubEnv('XDG_CACHE_HOME', undefined);
        vi.stubEnv('MODEM_OUTPUT_BUDGET_BYTES', '1');
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, writeStdout: (text: string) => stdout.push(text) };
        try {
            await writeBoundedCommandPayload(io, { payload: { records: [{ id: 'topic-1' }] } });
            const firstReceipt = outputArtifactReceiptEnvelopeSchema.parse(JSON.parse(stdout.join(''))).data.artifact;
            const storedContents = await readFile(firstReceipt.path, 'utf8');
            expect(firstReceipt.path.startsWith(path.join(home, '.cache', 'modem', 'artifacts'))).toBe(true);
            expect(path.basename(firstReceipt.path)).toBe(`${firstReceipt.sha256}.json`);
            expect((await stat(path.join(home, '.cache', 'modem'))).mode & 0o777).toBe(0o700);
            expect((await stat(path.dirname(firstReceipt.path))).mode & 0o777).toBe(0o700);
            expect((await stat(firstReceipt.path)).mode & 0o777).toBe(0o600);
            expect(firstReceipt.sha256).toBe(createHash('sha256').update(storedContents).digest('hex'));

            await chmod(firstReceipt.path, 0o644);
            stdout.length = 0;
            await writeBoundedCommandPayload(io, { payload: { records: [{ id: 'topic-1' }] } });
            expect(outputArtifactReceiptEnvelopeSchema.parse(JSON.parse(stdout.join(''))).data.artifact.path).toBe(firstReceipt.path);
            expect((await stat(firstReceipt.path)).mode & 0o777).toBe(0o600);

            await writeFile(firstReceipt.path, 'corrupt');
            stdout.length = 0;
            await expect(writeBoundedCommandPayload(io, { payload: { records: [{ id: 'topic-1' }] } })).rejects.toMatchObject({
                code: 'CLI_OUTPUT_EXISTS',
            });
            expect(await readFile(firstReceipt.path, 'utf8')).toBe('corrupt');
            expect((await readdir(path.dirname(firstReceipt.path))).filter((entry) => entry.includes('.tmp-'))).toEqual([]);
        } finally {
            process.umask(originalUmask);
            await rm(home, { recursive: true, force: true });
        }
    });

    it('rejects a symlinked automatic cache root before creating directories in its target', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-output-cache-link-'));
        const externalDirectory = path.join(root, 'external');
        const linkedCacheHome = path.join(root, 'linked-cache');
        await mkdir(externalDirectory);
        await symlink(externalDirectory, linkedCacheHome, process.platform === 'win32' ? 'junction' : 'dir');
        vi.stubEnv('XDG_CACHE_HOME', linkedCacheHome);
        vi.stubEnv('MODEM_OUTPUT_BUDGET_BYTES', '1');
        const io = createProcessCliIo(() => undefined);

        try {
            await expect(writeBoundedCommandPayload(io, { payload: { records: [{ id: 'topic-1' }] } })).rejects.toMatchObject({
                code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
            });
            await expect(stat(path.join(externalDirectory, 'modem'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
