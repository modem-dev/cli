import { fstatSync, writeSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { isatty } from 'node:tty';
import { CliExit } from '../core/cli-errors.ts';

/** One of the process's own output streams, whose write failures reach the caller. */
export interface ProcessOutput {
    /** Writes, or throws `CLI_OUTPUT_WRITE_FAILED` when this or an earlier write failed. A closed pipe discards. */
    write(data: string | Uint8Array): void;
    /** Resolves once everything written was accepted, or rejects with a write failure no caller has been told of yet. */
    flush(): Promise<void>;
}

/**
 * Wraps descriptor `fd` and the `stream` Node made for it.
 *
 * A file is written directly: Node's own file stream drops the rest of a short write without an error. A pipe or a
 * terminal is written through `stream`, so a slow reader never blocks the event loop and its signals; a failure
 * there arrives later, at the next `write` or at `flush`. `onClosed` is called when the reader has gone away.
 */
export function createProcessOutput(fd: number, stream: Writable, onClosed: () => void): ProcessOutput {
    const isFile = isFileDescriptor(fd);
    let failure: CliExit | undefined;
    let isFailureKnown = false;
    let isClosed = false;
    let lastWrite = Promise.resolve();

    const recordFailure = (cause: NodeJS.ErrnoException): void => {
        if (isClosed || failure !== undefined) return;
        if (cause.code === 'EPIPE') {
            isClosed = true;
            onClosed();
            return;
        }
        failure = new CliExit(`The command output could not be written (${cause.code ?? 'write failed'})`, 1, {
            code: 'CLI_OUTPUT_WRITE_FAILED',
            cause,
        });
    };
    const throwIfFailed = (): void => {
        if (failure === undefined) return;
        isFailureKnown = true;
        throw failure;
    };
    // Without a listener a failed write would end the process with a stack trace.
    stream.on('error', recordFailure);

    return {
        write: (data) => {
            throwIfFailed();
            if (isClosed) return;
            if (isFile) {
                try {
                    writeWhole(fd, Buffer.from(data));
                } catch (cause) {
                    recordFailure(cause instanceof Error ? cause : new Error('write failed'));
                }
                throwIfFailed();
                return;
            }
            lastWrite = new Promise((resolve) => {
                stream.write(data, (cause) => {
                    if (cause) recordFailure(cause);
                    resolve();
                });
            });
        },
        flush: async () => {
            await lastWrite;
            if (!isFailureKnown) throwIfFailed();
        },
    };
}

/** True for a regular file or a device such as `/dev/null`, which `writeSync` serves without waiting for a reader. */
function isFileDescriptor(fd: number): boolean {
    if (isatty(fd)) return false;
    const stats = fstatSync(fd);
    return stats.isFile() || stats.isCharacterDevice();
}

/** Writes every byte; the system may accept only some of them per call, and fails the call that can accept none. */
function writeWhole(fd: number, bytes: Uint8Array): void {
    let written = 0;
    while (written < bytes.byteLength) {
        const accepted = writeSync(fd, bytes, written);
        if (accepted === 0) throw new Error('write made no progress');
        written += accepted;
    }
}
