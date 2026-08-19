import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProcessCliIo } from '../output/cli-output.ts';
import { MAX_REQUEST_INPUT_BYTES, readBoundedUtf8Chunks } from './bounded-text-input.ts';

describe('bounded UTF-8 process input', () => {
    it('accepts exactly the request-input limit, including a code point split across chunks', async () => {
        const prefix = Buffer.alloc(MAX_REQUEST_INPUT_BYTES - 2, 0x61);
        const splitCodePoint = Buffer.from('é');

        const result = await readBoundedUtf8Chunks(
            (async function* () {
                yield prefix;
                yield splitCodePoint.subarray(0, 1);
                yield splitCodePoint.subarray(1);
            })(),
            MAX_REQUEST_INPUT_BYTES,
        );

        expect(Buffer.byteLength(result)).toBe(MAX_REQUEST_INPUT_BYTES);
        expect(result.endsWith('é')).toBe(true);
    });

    it('stops consuming stdin-like chunks as soon as the byte limit is exceeded', async () => {
        let yieldedAfterOverflow = false;
        const chunks = (async function* () {
            yield Buffer.from('1234');
            yield Buffer.from('5');
            yieldedAfterOverflow = true;
            yield Buffer.from('unreachable');
        })();

        await expect(readBoundedUtf8Chunks(chunks, 4)).rejects.toMatchObject({
            code: 'CLI_REQUEST_INPUT_TOO_LARGE',
            exitCode: 3,
            safeDetails: { maximum_bytes: 4, received_bytes: 5 },
        });
        expect(yieldedAfterOverflow).toBe(false);
    });

    it('enforces the bound while reading a real regular file', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-bounded-input-'));
        const inputPath = path.join(root, 'input.json');
        const io = createProcessCliIo(() => undefined);
        try {
            await writeFile(inputPath, '1234');
            await expect(io.readFile(inputPath, { maxBytes: 4 })).resolves.toBe('1234');

            await writeFile(inputPath, '12345');
            await expect(io.readFile(inputPath, { maxBytes: 4 })).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_TOO_LARGE',
                exitCode: 3,
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('rejects real symlinks and non-regular paths with stable errors', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-unsuitable-input-'));
        const targetPath = path.join(root, 'target.json');
        const linkPath = path.join(root, 'link.json');
        const io = createProcessCliIo(() => undefined);
        try {
            await writeFile(targetPath, '{}');
            await symlink(targetPath, linkPath);

            await expect(io.readFile(linkPath, { maxBytes: MAX_REQUEST_INPUT_BYTES })).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_SYMLINK_REJECTED',
                exitCode: 3,
            });
            await expect(io.readFile(root, { maxBytes: MAX_REQUEST_INPUT_BYTES })).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
                exitCode: 3,
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

describe.skipIf(process.platform === 'win32')('bounded UTF-8 POSIX special-file input', () => {
    it('rejects a real character device', async () => {
        const io = createProcessCliIo(() => undefined);
        await expect(io.readFile('/dev/null', { maxBytes: MAX_REQUEST_INPUT_BYTES })).rejects.toMatchObject({
            code: 'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
            exitCode: 3,
        });
    });

    it('rejects real FIFOs and sockets without opening or blocking on them', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-special-input-'));
        const fifoPath = path.join(root, 'input.fifo');
        const socketPath = path.join(root, 'input.sock');
        const io = createProcessCliIo(() => undefined);
        const server = createServer();
        try {
            execFileSync('mkfifo', [fifoPath]);
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(socketPath, resolve);
            });

            await expect(io.readFile(fifoPath, { maxBytes: MAX_REQUEST_INPUT_BYTES })).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
                exitCode: 3,
            });
            await expect(io.readFile(socketPath, { maxBytes: MAX_REQUEST_INPUT_BYTES })).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
                exitCode: 3,
            });
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await rm(root, { recursive: true, force: true });
        }
    });
});
