import { constants, lstat, open, readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { CliExit } from '../core/cli-errors.ts';
import type { CliReadTextOptions } from '../core/cli-io.ts';

/** Maximum UTF-8 source bytes accepted from request stdin or an `@file`. */
export const MAX_REQUEST_INPUT_BYTES = 16 * 1024 * 1024;

/** Reads UTF-8 file text, using a no-follow descriptor and incremental byte accounting when bounded. */
export async function readUtf8FileWithLimit(filePath: string, options?: CliReadTextOptions): Promise<string> {
    if (options?.maxBytes === undefined) return readFile(filePath, 'utf8');

    const initialStats = await lstat(filePath);
    if (initialStats.isSymbolicLink()) throw createRequestInputSymlinkError(filePath);
    if (!initialStats.isFile()) throw createRequestInputNotRegularFileError(filePath);

    let fileHandle;
    try {
        fileHandle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const openedStats = await fileHandle.stat();
        if (!openedStats.isFile()) throw createRequestInputNotRegularFileError(filePath);
        return await readBoundedUtf8Chunks(fileHandle.createReadStream({ autoClose: false }), options.maxBytes);
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        if (isNodeErrorCode(cause, 'ELOOP')) throw createRequestInputSymlinkError(filePath);
        throw cause;
    } finally {
        await fileHandle?.close();
    }
}

/** Decodes chunks while enforcing the cumulative source-byte limit before retaining an overflowing chunk. */
export async function readBoundedUtf8Chunks(chunks: AsyncIterable<Uint8Array | string>, maximumBytes: number): Promise<string> {
    const decoder = new StringDecoder('utf8');
    let byteCount = 0;
    let contents = '';

    for await (const streamChunk of chunks) {
        const chunk = Buffer.isBuffer(streamChunk) ? streamChunk : Buffer.from(streamChunk);
        byteCount += chunk.byteLength;
        if (byteCount > maximumBytes) throw createRequestInputTooLargeError(maximumBytes, byteCount);
        contents += decoder.write(chunk);
    }

    return contents + decoder.end();
}

/** Applies a bounded-read option to already materialized fake-IO text without changing the production reader contract. */
export function assertTextWithinReadLimit(contents: string, options?: CliReadTextOptions): string {
    if (options?.maxBytes === undefined) return contents;
    const byteCount = Buffer.byteLength(contents);
    if (byteCount > options.maxBytes) throw createRequestInputTooLargeError(options.maxBytes, byteCount);
    return contents;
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
