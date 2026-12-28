import { constants, lstat, open, readFile } from 'node:fs/promises';
import { CliExit } from '../core/cli-errors.ts';
import type { CliReadTextOptions } from '../core/cli-io.ts';

/** Maximum UTF-8 source bytes accepted from request stdin or an `@file`. */
export const MAX_REQUEST_INPUT_BYTES = 16 * 1024 * 1024;

/** Reads UTF-8 file text, with the bounds and refusals of {@link readFileBytesWithLimit} when a limit is given. */
export async function readUtf8FileWithLimit(filePath: string, options?: CliReadTextOptions): Promise<string> {
    if (options?.maxBytes === undefined) return readFile(filePath, 'utf8');
    return (await readFileBytesWithLimit(filePath, options.maxBytes)).toString('utf8');
}

/** Reads a regular file through a no-follow descriptor, refusing it once it passes `maximumBytes`. */
export async function readFileBytesWithLimit(filePath: string, maximumBytes: number): Promise<Buffer<ArrayBuffer>> {
    const initialStats = await lstat(filePath);
    if (initialStats.isSymbolicLink()) throw createRequestInputSymlinkError(filePath);
    if (!initialStats.isFile()) throw createRequestInputNotRegularFileError(filePath);

    let fileHandle;
    try {
        fileHandle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const openedStats = await fileHandle.stat();
        if (!openedStats.isFile()) throw createRequestInputNotRegularFileError(filePath);
        return await readBoundedBytes(fileHandle.createReadStream({ autoClose: false }), maximumBytes);
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        if (isNodeErrorCode(cause, 'ELOOP')) throw createRequestInputSymlinkError(filePath);
        throw cause;
    } finally {
        await fileHandle?.close();
    }
}

/** Collects chunks and decodes them as UTF-8, enforcing the cumulative source-byte limit. */
export async function readBoundedUtf8Chunks(chunks: AsyncIterable<Uint8Array | string>, maximumBytes: number): Promise<string> {
    return (await readBoundedBytes(chunks, maximumBytes)).toString('utf8');
}

/** Collects chunks unchanged, refusing the first one that crosses the cumulative byte limit. */
export async function readBoundedBytes(chunks: AsyncIterable<Uint8Array | string>, maximumBytes: number): Promise<Buffer<ArrayBuffer>> {
    const retainedChunks: Buffer[] = [];
    let byteCount = 0;
    for await (const streamChunk of chunks) {
        const chunk = Buffer.from(streamChunk);
        byteCount += chunk.byteLength;
        if (byteCount > maximumBytes) throw createRequestInputTooLargeError(maximumBytes, byteCount);
        retainedChunks.push(chunk);
    }
    return Buffer.concat(retainedChunks, byteCount);
}

/** Creates the stable refusal used when cumulative request input crosses its byte bound. */
function createRequestInputTooLargeError(maximumBytes: number, receivedBytes: number): CliExit {
    return new CliExit(`Request input exceeded the ${maximumBytes}-byte limit`, 3, {
        code: 'CLI_REQUEST_INPUT_TOO_LARGE',
        safeDetails: { maximum_bytes: maximumBytes, received_bytes: receivedBytes },
    });
}

/** Creates the stable refusal used when request input names a symbolic link. */
function createRequestInputSymlinkError(filePath: string): CliExit {
    return new CliExit(`Request input file is a symlink and was not followed: ${filePath}`, 3, {
        code: 'CLI_REQUEST_INPUT_SYMLINK_REJECTED',
        safeDetails: { path: filePath },
    });
}

/** Creates the stable refusal shared by directories, FIFOs, devices, and sockets. */
function createRequestInputNotRegularFileError(filePath: string): CliExit {
    return new CliExit(`Request input path is not a regular file: ${filePath}`, 3, {
        code: 'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
        safeDetails: { path: filePath },
    });
}

/** Narrows platform IO failures without coupling this module to another filesystem helper. */
function isNodeErrorCode(cause: unknown, code: string): cause is NodeJS.ErrnoException {
    return cause instanceof Error && 'code' in cause && cause.code === code;
}
