import { createHash } from 'node:crypto';
import { constants, mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { isNodeErrorCode, isProcessBackedCliIo, resolveModemCacheDirectory } from '../output/command-output.ts';
import { assertNoSymlinkOrJunctionAncestors, type FsAncestorContainmentOptions } from '../safety/fs-containment.ts';

/** Replay artifacts expire after one day and are removed opportunistically by later CLI runs. */
export const RECOVERY_ARTIFACT_RETENTION_MS = 24 * 60 * 60 * 1_000;

/** A runnable reference to reviewed bytes that keeps those bytes out of stdout argv. */
export interface RecoveryInputReference {
    readonly argument: string;
    readonly sha256: string;
    readonly storage: 'digest-bound-source' | 'secure-artifact';
    readonly expires_at?: string;
}

const cleanupReferencesByRecoveryInput = new WeakMap<RecoveryInputReference, readonly RecoveryInputReference[]>();

/** Computes the digest used to bind reviewed input bytes to later execution. */
export function calculateRecoveryInputSha256(contents: string): string {
    return createHash('sha256').update(contents).digest('hex');
}

/** Refuses execution when a mutable input source no longer contains the reviewed bytes. */
export function assertRecoveryInputSha256(contents: string, expectedSha256: string | undefined, subject: string): void {
    if (expectedSha256 === undefined) return;
    if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
        throw new CliExit(`${subject} SHA-256 must contain exactly 64 lowercase hexadecimal characters`, 3, {
            code: 'CLI_RECOVERY_SHA256_INVALID',
        });
    }
    const actualSha256 = calculateRecoveryInputSha256(contents);
    if (actualSha256 !== expectedSha256) {
        throw new CliExit(`${subject} changed after the recovery step was created`, 3, {
            code: 'CLI_RECOVERY_INPUT_CHANGED',
            safeDetails: { expected_sha256: expectedSha256, actual_sha256: actualSha256 },
        });
    }
}

/** Creates a digest-bound source reference or a mode-0600 artifact for stdin/inline input. */
export async function createRecoveryInputReference(
    io: CliIo,
    originalSource: string,
    resolvedContents: string,
    options: { readonly cleanupReferences?: readonly RecoveryInputReference[] } = {},
): Promise<RecoveryInputReference> {
    const sha256 = calculateRecoveryInputSha256(resolvedContents);
    if (originalSource.startsWith('@') && originalSource.length > 1) {
        const reference: RecoveryInputReference = {
            argument: `@${path.resolve(io.cwd(), originalSource.slice(1))}`,
            sha256,
            storage: 'digest-bound-source',
        };
        registerRecoveryCleanupReferences(reference, options.cleanupReferences);
        return reference;
    }

    const replayDirectory = path.join(resolveModemCacheDirectory(io), 'replay');
    const artifactPath = path.join(replayDirectory, `${sha256}.json`);
    await writeSecureReplayArtifact(io, replayDirectory, artifactPath, resolvedContents);
    const reference: RecoveryInputReference = {
        argument: `@${artifactPath}`,
        sha256,
        storage: 'secure-artifact',
        expires_at: new Date(Date.now() + RECOVERY_ARTIFACT_RETENTION_MS).toISOString(),
    };
    registerRecoveryCleanupReferences(reference, options.cleanupReferences);
    return reference;
}

/** Removes a secure recovery artifact and any private sidecars after successful mutation output. */
export async function removeRecoveryInputReference(io: CliIo, reference: RecoveryInputReference): Promise<void> {
    const cleanupFailures: unknown[] = [];
    const visitedReferences = new Set<RecoveryInputReference>();

    async function removeReference(currentReference: RecoveryInputReference): Promise<void> {
        if (visitedReferences.has(currentReference)) return;
        visitedReferences.add(currentReference);

        if (currentReference.storage === 'secure-artifact') {
            try {
                await io.removeFile(currentReference.argument.slice(1));
            } catch (cause) {
                if (!isNodeErrorCode(cause, 'ENOENT')) cleanupFailures.push(cause);
            }
        }
        for (const cleanupReference of cleanupReferencesByRecoveryInput.get(currentReference) ?? []) {
            await removeReference(cleanupReference);
        }
    }

    await removeReference(reference);
    if (cleanupFailures.length > 0) throw cleanupFailures[0];
}

/** Associates private sidecars with an in-process recovery reference without exposing them in JSON output. */
function registerRecoveryCleanupReferences(
    reference: RecoveryInputReference,
    cleanupReferences: readonly RecoveryInputReference[] | undefined,
): void {
    if (cleanupReferences !== undefined && cleanupReferences.length > 0) {
        cleanupReferencesByRecoveryInput.set(reference, [...cleanupReferences]);
    }
}

/** Refuses a stale process-backed replay artifact before reading its secret bytes. */
export async function assertRecoveryArtifactFresh(io: CliIo, sourcePath: string): Promise<void> {
    if (!isProcessBackedCliIo(io)) return;
    const replayDirectory = path.join(resolveModemCacheDirectory(io), 'replay');
    const resolvedPath = path.resolve(io.cwd(), sourcePath);
    if (path.dirname(resolvedPath) !== replayDirectory) return;
    await assertNoSymlinkOrJunctionAncestors(resolvedPath, resolveRecoveryCacheContainmentOptions(io));

    try {
        const metadata = await stat(resolvedPath);
        if (Date.now() - metadata.mtimeMs <= RECOVERY_ARTIFACT_RETENTION_MS) return;
        await unlink(resolvedPath).catch(() => undefined);
        throw new CliExit(`Recovery input artifact expired after ${RECOVERY_ARTIFACT_RETENTION_MS}ms: ${resolvedPath}`, 3, {
            code: 'CLI_RECOVERY_ARTIFACT_EXPIRED',
            safeDetails: { path: resolvedPath, retention_ms: RECOVERY_ARTIFACT_RETENTION_MS },
        });
    } catch (cause) {
        // The caller's read boundary owns the stable "unreadable" classification for a missing file.
        if (isNodeErrorCode(cause, 'ENOENT')) return;
        if (cause instanceof CliExit) throw cause;
        throw new CliExit(`Recovery input artifact could not be inspected: ${resolvedPath}`, 1, {
            code: 'CLI_RECOVERY_ARTIFACT_INSPECTION_FAILED',
            cause,
        });
    }
}

/** Writes exact replay bytes without following or replacing the final path. */
async function writeSecureReplayArtifact(io: CliIo, replayDirectory: string, artifactPath: string, contents: string): Promise<void> {
    if (!isProcessBackedCliIo(io)) {
        await io.mkdir(replayDirectory, { mode: 0o700 });
        const state = await io.inspectPath(artifactPath);
        if (state.kind === 'symlink') {
            throw new CliExit(`Recovery input path is a symlink and was not followed: ${artifactPath}`, 3, {
                code: 'CLI_RECOVERY_ARTIFACT_SYMLINK_REJECTED',
            });
        }
        if (state.kind !== 'missing') {
            if ((await io.readFile(artifactPath)) === contents) return;
            throw new CliExit(`Recovery input path already exists with different contents: ${artifactPath}`, 3, {
                code: 'CLI_RECOVERY_ARTIFACT_CONFLICT',
            });
        }
        await io.writeFile(artifactPath, contents, { mode: 0o600 });
        return;
    }

    await assertNoSymlinkOrJunctionAncestors(artifactPath, resolveRecoveryCacheContainmentOptions(io));
    await mkdir(replayDirectory, { recursive: true, mode: 0o700 });
    await removeExpiredReplayArtifacts(replayDirectory);
    let fileHandle;
    try {
        fileHandle = await open(artifactPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await fileHandle.writeFile(contents, { encoding: 'utf8' });
        await fileHandle.sync();
    } catch (cause) {
        if (!isNodeErrorCode(cause, 'EEXIST')) throw cause;
        const existingHandle = await open(artifactPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const metadata = await existingHandle.stat();
            if (!metadata.isFile()) {
                throw new CliExit(`Recovery input path is not a regular file: ${artifactPath}`, 3, {
                    code: 'CLI_RECOVERY_ARTIFACT_CONFLICT',
                });
            }
            if ((metadata.mode & 0o777) !== 0o600) await existingHandle.chmod(0o600);
            const existingContents = await existingHandle.readFile({ encoding: 'utf8' });
            if (existingContents === contents) return;
        } finally {
            await existingHandle.close();
        }
        throw new CliExit(`Recovery input path already exists with different contents: ${artifactPath}`, 3, {
            code: 'CLI_RECOVERY_ARTIFACT_CONFLICT',
        });
    } finally {
        await fileHandle?.close();
    }
}

/** Walks replay cache ancestors from the filesystem root while allowing only platform-owned aliases. */
export function resolveRecoveryCacheContainmentOptions(io: CliIo): FsAncestorContainmentOptions {
    const cacheDirectory = path.resolve(resolveModemCacheDirectory(io));
    if (process.platform === 'darwin') {
        for (const platformAlias of ['/tmp', '/var']) {
            if (isPathInsideOrEqual(cacheDirectory, platformAlias)) {
                return { boundaryDirectory: platformAlias, inspectBoundary: false };
            }
        }
    }
    return { boundaryDirectory: path.parse(cacheDirectory).root };
}

/** True when a replay cache path is equal to or beneath one trusted platform alias. */
function isPathInsideOrEqual(candidate: string, boundary: string): boolean {
    const relative = path.relative(boundary, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** Removes expired replay files without traversing directories or following links. */
async function removeExpiredReplayArtifacts(replayDirectory: string): Promise<void> {
    const entries = await readdir(replayDirectory, { withFileTypes: true });
    const expirationThreshold = Date.now() - RECOVERY_ARTIFACT_RETENTION_MS;
    await Promise.all(
        entries.map(async (entry) => {
            if (!entry.isFile()) return;
            const entryPath = path.join(replayDirectory, entry.name);
            let metadata: Awaited<ReturnType<typeof stat>>;
            try {
                metadata = await stat(entryPath);
            } catch (cause) {
                // Another CLI can consume or sweep the same replay artifact between readdir and stat.
                if (isNodeErrorCode(cause, 'ENOENT')) return;
                throw cause;
            }
            if (metadata.mtimeMs >= expirationThreshold) return;
            await unlink(entryPath).catch((cause: unknown) => {
                if (!isNodeErrorCode(cause, 'ENOENT')) throw cause;
            });
        }),
    );
}
