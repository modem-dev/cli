import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CliExit } from './cli-errors.ts';

/** Options for portable ancestor symlink rejection beneath a trusted boundary. */
export interface FsAncestorContainmentOptions {
    /**
     * Highest directory the walk reaches (typically `cwd` or `HOME`).
     *
     * Ancestors above this boundary are ignored so platform path aliases such as macOS
     * `/var` → `/private/var` do not block ordinary installs under the temp directory or home.
     */
    readonly boundaryDirectory: string;
    /** Skip lstat only for a platform-owned alias selected as the trusted boundary itself. */
    readonly inspectBoundary?: boolean;
}

/**
 * Rejects detectable symlink or junction ancestors of a sensitive write path beneath a boundary.
 *
 * Walks every existing parent of `targetPath` with `lstat` up to and including `boundaryDirectory`,
 * never the final leaf, so callers that already refuse or open the leaf with `O_NOFOLLOW` keep that
 * contract. Windows junctions appear as symbolic links to `lstat`, so the same check covers both.
 *
 * Residual TOCTOU: a concurrent same-user directory rename can still replace a checked ancestor with
 * a symlink between this walk and the subsequent mkdir/open/link. Portable hardening cannot close
 * that race without platform-specific `openat2`-style resolution; document and accept it.
 */
export async function assertNoSymlinkOrJunctionAncestors(
    targetPath: string,
    options: FsAncestorContainmentOptions,
): Promise<void> {
    const boundary = path.resolve(options.boundaryDirectory);
    let current = path.resolve(path.dirname(targetPath));

    while (true) {
        if (!isPathInsideOrEqual(current, boundary)) {
            // Above the trusted root: stop. System path aliases outside the writable subtree are not
            // treated as install containment failures.
            return;
        }

        if (current === boundary && options.inspectBoundary === false) return;

        try {
            const stats = await lstat(current);
            if (stats.isSymbolicLink()) {
                throw new CliExit(`Path has a symlinked or junction ancestor and was not followed: ${targetPath}`, 3, {
                    code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
                    safeDetails: { path: targetPath, ancestor: current, boundary },
                });
            }
        } catch (error) {
            if (error instanceof CliExit) throw error;
            // Missing parents are created later as real directories; only existing ancestors can sneak a link in.
            if (!isNodeErrorCode(error, 'ENOENT')) throw error;
        }

        if (current === boundary) return;
        const parent = path.dirname(current);
        if (parent === current) return;
        current = parent;
    }
}

/**
 * True when `candidatePath` and `expectedPath` name the same filesystem object after resolving every
 * symlink on both sides. Lexical `path.normalize` / `path.resolve` equality is not enough: two
 * strings can denote one directory, or look similar while resolving apart.
 */
export async function pathsResolveToSameRealIdentity(candidatePath: string, expectedPath: string): Promise<boolean> {
    try {
        const [candidateReal, expectedReal] = await Promise.all([realpath(candidatePath), realpath(expectedPath)]);
        return candidateReal === expectedReal;
    } catch {
        return false;
    }
}

/** Narrows filesystem failures by their stable Node error code without importing the output layer. */
function isNodeErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
    return error instanceof Error && 'code' in error && error.code === code;
}

/** True when `candidate` is `boundary` or a path beneath it (lexical, after resolve). */
function isPathInsideOrEqual(candidate: string, boundary: string): boolean {
    const relative = path.relative(boundary, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
