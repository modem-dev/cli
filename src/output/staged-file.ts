import { randomUUID } from 'node:crypto';
import { access, constants, link, lstat, mkdir, open, stat, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { CliStagedFile, CliUnwritableParent } from '../core/cli-io.ts';

/** `CliIo.stageFile` on the real filesystem: a private temporary file beside `outputPath`, published by hard link. */
export async function stageFile(outputPath: string): Promise<CliStagedFile> {
    await mkdir(path.dirname(outputPath), { recursive: true });
    const temporaryPath = `${outputPath}.tmp-${process.pid}-${randomUUID()}`;
    const fileHandle = await openPrivateFile(temporaryPath);
    let discarding: Promise<void> | undefined;
    const discard = (): Promise<void> => {
        discarding ??= (async () => {
            // Closing waits for a write in progress. Neither step can fail in a way the caller could act on.
            await fileHandle.close().catch(() => undefined);
            await unlink(temporaryPath).catch(() => undefined);
        })();
        return discarding;
    };
    return {
        write: async (chunk) => {
            let persistedByteCount = 0;
            while (persistedByteCount < chunk.byteLength) {
                const { bytesWritten } = await fileHandle.write(chunk, persistedByteCount, chunk.byteLength - persistedByteCount);
                if (bytesWritten === 0) throw new Error('CLI output write made no progress');
                persistedByteCount += bytesWritten;
            }
        },
        publish: async () => {
            try {
                await fileHandle.sync();
                await publishStagedFile(fileHandle, temporaryPath, outputPath);
                return true;
            } catch (cause) {
                if (hasNodeErrorCode(cause, 'EEXIST', 'ELOOP')) return false;
                throw cause;
            } finally {
                await discard();
            }
        },
        discard,
    };
}

/** `CliIo.findUnwritableParent` on the real filesystem, following links as creating the file would. */
export async function findUnwritableParent(filePath: string): Promise<CliUnwritableParent | undefined> {
    let directory = path.dirname(filePath);
    while (true) {
        try {
            if (!(await stat(directory)).isDirectory()) return { path: directory, reason: 'not_a_directory' };
            await access(directory, constants.W_OK | constants.X_OK);
            return undefined;
        } catch (cause) {
            if (hasNodeErrorCode(cause, 'EACCES', 'EPERM', 'EROFS')) return { path: directory, reason: 'not_writable' };
            if (!hasNodeErrorCode(cause, 'ENOENT', 'ENOTDIR')) return undefined;
            if (await isLink(directory)) return { path: directory, reason: 'not_a_directory' };
        }
        const parent = path.dirname(directory);
        if (parent === directory) return undefined;
        directory = parent;
    }
}

/** True for a link itself, whatever it points at. */
async function isLink(candidatePath: string): Promise<boolean> {
    try {
        return (await lstat(candidatePath)).isSymbolicLink();
    } catch {
        return false;
    }
}

/** Opens one private file and removes it if descriptor-based mode enforcement fails. */
async function openPrivateFile(filePath: string): Promise<FileHandle> {
    const fileHandle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
        await fileHandle.chmod(0o600);
        return fileHandle;
    } catch (cause) {
        await fileHandle.close().catch(() => undefined);
        await unlink(filePath).catch(() => undefined);
        throw cause;
    }
}

/** Publishes only the private regular file represented by the still-open staging descriptor. */
async function publishStagedFile(fileHandle: FileHandle, temporaryPath: string, outputPath: string): Promise<void> {
    const descriptorStats = await fileHandle.stat({ bigint: true });
    const temporaryStats = await lstat(temporaryPath, { bigint: true });
    if (!temporaryStats.isFile() || !isSameFileIdentity(descriptorStats, temporaryStats)) {
        throw new Error(`CLI staged output identity changed before publication: ${temporaryPath}`);
    }

    // Node has no portable rename-no-replace. Hard linking is the atomic no-overwrite publication step;
    // filesystems without hard-link support fail rather than exposing a partial destination.
    await link(temporaryPath, outputPath);
    const outputStats = await lstat(outputPath, { bigint: true });
    const privateMode = process.platform === 'win32' || (outputStats.mode & 0o777n) === 0o600n;
    if (!outputStats.isFile() || !privateMode || !isSameFileIdentity(descriptorStats, outputStats)) {
        throw new Error(`CLI published output identity mismatch: ${outputPath}`);
    }
}

/** Compares the stable filesystem identity shared by one descriptor and its hard links. */
function isSameFileIdentity(
    left: { readonly dev: bigint; readonly ino: bigint },
    right: { readonly dev: bigint; readonly ino: bigint },
): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

/** Narrows filesystem failures by their stable Node error code. */
function hasNodeErrorCode(cause: unknown, ...codes: readonly string[]): boolean {
    return cause instanceof Error && 'code' in cause && codes.some((code) => code === cause.code);
}
