import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CliIo } from '../core/cli-io.ts';
import { MODEM_CLI_SKILL_PATH, MODEM_CLI_VERSION } from '../package-assets.ts';

/**
 * The file `skill install` writes into every copy it makes. It is what makes a directory this CLI's to
 * replace or remove: without it, or with content that no longer hashes to what it records, the
 * directory is somebody else's and is left alone.
 */
export const SKILL_COPY_MARKER_FILE = '.modem-skill.json';

const skillCopyMarkerSchema = z
    .object({
        installed_by: z.literal('@modem-dev/cli'),
        version: z.string().min(1).max(64),
        content_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .strict();

/** Bounds on reading a directory that claims to be a copy, so a large tree someone else owns is not walked. */
const MAX_SKILL_COPY_ENTRIES = 256;
const MAX_SKILL_COPY_FILE_BYTES = 1024 * 1024;
const MAX_SKILL_COPY_MARKER_BYTES = 4096;

/** Files an operating system's file manager leaves in a directory it shows; they are not part of a skill. */
const OS_METADATA_FILE_NAMES: ReadonlySet<string> = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** One skill file, by its `/`-separated path relative to the skill directory. */
interface SkillFile {
    readonly relativePath: string;
    readonly contents: string;
}

/** An own copy of the skill: `copied` when it is this CLI's version and content, else `outdated_copy`. */
export interface SkillCopyInspection {
    readonly status: 'copied' | 'outdated_copy';
    /** The CLI version that wrote the copy. */
    readonly version: string;
}

let bundledSkillFiles: Promise<readonly SkillFile[]> | undefined;

/**
 * Classifies a directory at a skill install path: an own copy, current or outdated, or `undefined` when
 * this CLI did not write it (no valid marker, files changed since, or a link or other non-file inside).
 */
export async function inspectSkillCopy(io: CliIo, directory: string): Promise<SkillCopyInspection | undefined> {
    const marker = await readSkillCopyMarker(io, directory);
    if (marker === undefined) return undefined;
    const files = await readInstalledSkillFiles(io, directory);
    if (files === undefined || hashSkillFiles(files) !== marker.content_sha256) return undefined;
    const current = marker.version === MODEM_CLI_VERSION && marker.content_sha256 === hashSkillFiles(await readBundledSkillFiles());
    return { status: current ? 'copied' : 'outdated_copy', version: marker.version };
}

/**
 * Writes a complete copy of the bundled skill into `stagingDirectory`, a fresh path. The marker is written
 * last, and the caller moves the finished directory into place with one rename, so a crash leaves either
 * the previous state or a staging directory, never a partial copy at the install path that reads as current.
 */
export async function writeBundledSkillCopy(io: CliIo, stagingDirectory: string): Promise<void> {
    const files = await readBundledSkillFiles();
    await io.mkdir(stagingDirectory);
    for (const file of files) {
        const filePath = path.join(stagingDirectory, ...file.relativePath.split('/'));
        await io.mkdir(path.dirname(filePath));
        await io.writeFile(filePath, file.contents);
    }
    const marker: z.infer<typeof skillCopyMarkerSchema> = {
        installed_by: '@modem-dev/cli',
        version: MODEM_CLI_VERSION,
        content_sha256: hashSkillFiles(files),
    };
    await io.writeFile(path.join(stagingDirectory, SKILL_COPY_MARKER_FILE), `${JSON.stringify(marker, null, 4)}\n`);
}

/** Reads the package's own skill directory once. It is package data, so it is read from disk, not through {@link CliIo}. */
function readBundledSkillFiles(): Promise<readonly SkillFile[]> {
    bundledSkillFiles ??= (async () => {
        const entries = await readdir(MODEM_CLI_SKILL_PATH, { recursive: true, withFileTypes: true });
        const files = await Promise.all(
            entries
                .filter((entry) => entry.isFile() && !OS_METADATA_FILE_NAMES.has(entry.name))
                .map(async (entry) => {
                    const absolutePath = path.join(entry.parentPath, entry.name);
                    return {
                        relativePath: path.relative(MODEM_CLI_SKILL_PATH, absolutePath).split(path.sep).join('/'),
                        contents: await readFile(absolutePath, 'utf8'),
                    };
                }),
        );
        return sortSkillFiles(files);
    })();
    return bundledSkillFiles;
}

async function readSkillCopyMarker(io: CliIo, directory: string): Promise<z.infer<typeof skillCopyMarkerSchema> | undefined> {
    const markerPath = path.join(directory, SKILL_COPY_MARKER_FILE);
    if ((await io.inspectPath(markerPath)).kind !== 'other') return undefined;
    try {
        const contents = await io.readFile(markerPath, { maxBytes: MAX_SKILL_COPY_MARKER_BYTES });
        const result = skillCopyMarkerSchema.safeParse(JSON.parse(contents));
        return result.success ? result.data : undefined;
    } catch {
        return undefined;
    }
}

/** Reads every file of an installed copy except the marker and OS metadata; `undefined` when anything in it is not a plain file or directory. */
async function readInstalledSkillFiles(io: CliIo, root: string): Promise<readonly SkillFile[] | undefined> {
    const files: SkillFile[] = [];
    const pending = [''];
    let entryCount = 0;
    while (pending.length > 0) {
        const relativeDirectory = pending.pop() ?? '';
        const names = (await io.listDirectory(path.join(root, ...relativeDirectory.split('/')))) ?? [];
        for (const name of names) {
            entryCount += 1;
            if (entryCount > MAX_SKILL_COPY_ENTRIES) return undefined;
            const relativePath = relativeDirectory === '' ? name : `${relativeDirectory}/${name}`;
            if (relativePath === SKILL_COPY_MARKER_FILE) continue;
            const absolutePath = path.join(root, ...relativePath.split('/'));
            const state = await io.inspectPath(absolutePath);
            if (state.kind === 'directory') {
                pending.push(relativePath);
                continue;
            }
            if (state.kind !== 'other') return undefined;
            if (OS_METADATA_FILE_NAMES.has(name)) continue;
            try {
                files.push({ relativePath, contents: await io.readFile(absolutePath, { maxBytes: MAX_SKILL_COPY_FILE_BYTES }) });
            } catch {
                return undefined;
            }
        }
    }
    return sortSkillFiles(files);
}

function sortSkillFiles(files: readonly SkillFile[]): readonly SkillFile[] {
    return [...files].sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0));
}

/** Hashes paths and contents together, length-prefixed so no two different trees hash alike. */
function hashSkillFiles(files: readonly SkillFile[]): string {
    const hash = createHash('sha256');
    for (const file of files) {
        for (const part of [file.relativePath, file.contents]) {
            hash.update(`${Buffer.byteLength(part)}:`);
            hash.update(part);
        }
    }
    return hash.digest('hex');
}
