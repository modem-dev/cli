import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createProcessOutput } from './process-output.ts';

function systemError(code: string): Error {
    return Object.assign(new Error(`write ${code}`), { code });
}

/** A stream standing in for a pipe whose every write ends with `cause`. */
function pipeThatFails(cause: Error | null): Writable {
    return new Writable({ write: (_chunk, _encoding, callback) => setImmediate(callback, cause), autoDestroy: false });
}

/** `createProcessOutput` for a pipe; a directory is the descriptor at hand that is neither a file nor a device. */
function openPipeOutput(directory: string, stream: Writable, onClosed: () => void) {
    const fd = openSync(directory, 'r');
    try {
        return createProcessOutput(fd, stream, onClosed);
    } finally {
        closeSync(fd);
    }
}

describe('process output', () => {
    let root = '';
    beforeEach(() => {
        root = mkdtempSync(path.join(tmpdir(), 'modem-process-output-'));
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('writes text and bytes to a file in order, without its stream', async () => {
        const file = path.join(root, 'out');
        const fd = openSync(file, 'w');
        const output = createProcessOutput(fd, pipeThatFails(systemError('EIO')), () => undefined);

        output.write('é1');
        output.write(Uint8Array.from([0xff, 0x0a]));
        await output.flush();
        closeSync(fd);

        expect(readFileSync(file)).toEqual(Buffer.from([0xc3, 0xa9, 0x31, 0xff, 0x0a]));
    });

    it('throws at once, and again, when a file cannot be written, and does not repeat it on flush', async () => {
        const file = path.join(root, 'out');
        closeSync(openSync(file, 'w'));
        const fd = openSync(file, 'r');
        const output = createProcessOutput(fd, pipeThatFails(null), () => undefined);

        expect(() => output.write('x')).toThrow(expect.objectContaining({ code: 'CLI_OUTPUT_WRITE_FAILED' }));
        expect(() => output.write('x')).toThrow(expect.objectContaining({ code: 'CLI_OUTPUT_WRITE_FAILED' }));
        await expect(output.flush()).resolves.toBeUndefined();
        closeSync(fd);
    });

    it('reports a pipe failure at flush and at the next write', async () => {
        const output = openPipeOutput(root, pipeThatFails(systemError('EIO')), () => undefined);

        output.write('x');

        await expect(output.flush()).rejects.toMatchObject({ code: 'CLI_OUTPUT_WRITE_FAILED', message: expect.stringContaining('EIO') });
        expect(() => output.write('x')).toThrow(expect.objectContaining({ code: 'CLI_OUTPUT_WRITE_FAILED' }));
    });

    it('says once that the reader has gone, and discards the rest', async () => {
        const onClosed = vi.fn<() => void>();
        const output = openPipeOutput(root, pipeThatFails(systemError('EPIPE')), onClosed);

        output.write('x');
        await output.flush();
        output.write('y');
        await output.flush();

        expect(onClosed).toHaveBeenCalledTimes(1);
    });
});
