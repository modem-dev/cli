import { mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { createTestCliIo } from '../core/test-cli-io.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import {
    assertRawApiRecoveryRequestBounds,
    createRawApiRecoveryManifest,
    MAX_RAW_API_RECOVERY_IDEMPOTENCY_KEY_BYTES,
    MAX_RAW_API_RECOVERY_MANIFEST_BYTES,
    MAX_RAW_API_RECOVERY_PATH_BYTES,
    MAX_RAW_API_RECOVERY_QUERY_ENTRIES,
    MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES,
    MAX_RAW_API_RECOVERY_QUERY_TOTAL_BYTES,
    readRawApiRecoveryManifest,
    removeRawApiRecoveryReplay,
    type RawApiRecoveryManifest,
} from './raw-api-recovery.ts';
import { calculateRecoveryInputSha256 } from './recovery-input.ts';
import {
    MAX_API_REQUEST_HEADER_ENTRIES,
    MAX_API_REQUEST_HEADER_ENTRY_BYTES,
    MAX_API_REQUEST_HEADER_TOTAL_BYTES,
} from './request-headers.ts';

const NORMAL_MANIFEST: RawApiRecoveryManifest = {
    version: 1,
    method: 'POST',
    path: '/v1/contacts',
    query: ['include=company'],
    headers: ['content-type: application/json'],
    body: '{"name":"Ada"}',
    automatic_idempotency: true,
};

interface StoredBodyReference {
    readonly path: string;
    readonly sha256: string;
}

interface StoredManifestV2 {
    readonly version: 2;
    readonly body_reference?: StoredBodyReference;
}

describe('raw API recovery manifests', () => {
    it.each([
        [
            'path bytes',
            {
                path: 'a'.repeat(MAX_RAW_API_RECOVERY_PATH_BYTES),
                query: [],
            },
        ],
        [
            'query cardinality',
            {
                path: '/',
                query: Array.from({ length: MAX_RAW_API_RECOVERY_QUERY_ENTRIES }, () => 'x=y'),
            },
        ],
        [
            'query entry bytes',
            {
                path: '/',
                query: ['a'.repeat(MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES)],
            },
        ],
        [
            'cumulative query bytes',
            {
                path: '/',
                query: Array.from({ length: 8 }, () => 'a'.repeat(MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES)),
            },
        ],
    ])('accepts raw request %s at the replay boundary', (_case, request) => {
        expect(() => assertRawApiRecoveryRequestBounds(request)).not.toThrow();
    });

    it('passes the 1 MiB manifest cap to fake IO and preserves its stable limit error', async () => {
        let observedMaximumBytes: number | undefined;
        const baseIo = createTestCliIo();
        const io: CliIo = {
            ...baseIo,
            readFile: async (_manifestPath, options) => {
                observedMaximumBytes = options?.maxBytes;
                throw new CliExit(`Request input exceeded the ${String(options?.maxBytes)}-byte limit`, 3, {
                    code: 'CLI_REQUEST_INPUT_TOO_LARGE',
                });
            },
        };

        await expect(readRawApiRecoveryManifest(io, 'oversized.json', 'a'.repeat(64))).rejects.toMatchObject({
            code: 'CLI_REQUEST_INPUT_TOO_LARGE',
            exitCode: 3,
        });
        expect(observedMaximumBytes).toBe(MAX_RAW_API_RECOVERY_MANIFEST_BYTES);
    });

    it('stores the body in a separately bounded digest-bound artifact and reconstructs it through fake IO', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' } });

        const reference = await createRawApiRecoveryManifest(io, NORMAL_MANIFEST);
        const rawStoredManifest = await io.readFile(reference.argument.slice(1));
        // SAFETY: createRawApiRecoveryManifest produced this private version-2 storage envelope.
        const storedManifest = JSON.parse(rawStoredManifest) as StoredManifestV2;

        expect(storedManifest.version).toBe(2);
        expect(rawStoredManifest).not.toContain(NORMAL_MANIFEST.body);
        expect(Buffer.byteLength(rawStoredManifest)).toBeLessThan(MAX_RAW_API_RECOVERY_MANIFEST_BYTES);
        expect(storedManifest.body_reference?.sha256).toBe(calculateRecoveryInputSha256(NORMAL_MANIFEST.body ?? ''));
        expect(await io.readFile(storedManifest.body_reference?.path ?? '')).toBe(NORMAL_MANIFEST.body);
        await expect(readRawApiRecoveryManifest(io, reference.argument.slice(1), reference.sha256)).resolves.toEqual(NORMAL_MANIFEST);
    });

    it('keeps small version-1 embedded-body manifests replayable', async () => {
        const rawManifest = JSON.stringify(NORMAL_MANIFEST);
        const io = createTestCliIo({ files: { 'legacy.json': rawManifest } });

        await expect(readRawApiRecoveryManifest(io, 'legacy.json', calculateRecoveryInputSha256(rawManifest))).resolves.toEqual(
            NORMAL_MANIFEST,
        );
    });

    it.each([
        ['query', { query: Array.from({ length: MAX_RAW_API_RECOVERY_QUERY_ENTRIES + 1 }, () => 'x=y') }],
        ['headers', { headers: Array.from({ length: MAX_API_REQUEST_HEADER_ENTRIES + 1 }, () => 'X-Test: value') }],
    ])('rejects excessive %s cardinality before schema copying', async (_field, override) => {
        const rawManifest = JSON.stringify({ ...NORMAL_MANIFEST, ...override });
        const io = createTestCliIo({ files: { 'many-entries.json': rawManifest } });

        await expect(readRawApiRecoveryManifest(io, 'many-entries.json', calculateRecoveryInputSha256(rawManifest))).rejects.toMatchObject({
            code: 'CLI_API_REPLAY_MANIFEST_INVALID',
            exitCode: 3,
        });
    });

    it.each([
        ['path', { path: `/${'💥'.repeat(Math.ceil(MAX_RAW_API_RECOVERY_PATH_BYTES / 4))}` }],
        ['query entry', { query: [`key=${'💥'.repeat(Math.ceil(MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES / 4))}`] }],
        [
            'query total',
            {
                query: Array.from(
                    { length: Math.floor(MAX_RAW_API_RECOVERY_QUERY_TOTAL_BYTES / MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES) + 1 },
                    () => `key=${'a'.repeat(MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES - 4)}`,
                ),
            },
        ],
        ['header entry', { headers: [`X-Test: ${'💥'.repeat(Math.ceil(MAX_API_REQUEST_HEADER_ENTRY_BYTES / 4))}`] }],
        [
            'header total',
            {
                headers: Array.from(
                    { length: Math.floor(MAX_API_REQUEST_HEADER_TOTAL_BYTES / MAX_API_REQUEST_HEADER_ENTRY_BYTES) + 1 },
                    () => `X-Test: ${'a'.repeat(MAX_API_REQUEST_HEADER_ENTRY_BYTES - 8)}`,
                ),
            },
        ],
        ['idempotency key', { idempotency_key: '💥'.repeat(Math.floor(MAX_RAW_API_RECOVERY_IDEMPOTENCY_KEY_BYTES / 4) + 1) }],
    ])('rejects a %s beyond its UTF-8 byte budget', async (_field, override) => {
        const rawManifest = JSON.stringify({ ...NORMAL_MANIFEST, ...override });
        const io = createTestCliIo({ files: { 'large-field.json': rawManifest } });

        await expect(readRawApiRecoveryManifest(io, 'large-field.json', calculateRecoveryInputSha256(rawManifest))).rejects.toMatchObject({
            code: 'CLI_API_REPLAY_MANIFEST_INVALID',
            exitCode: 3,
        });
    });

    it('rejects a changed body sidecar before replay through fake IO', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' } });
        const reference = await createRawApiRecoveryManifest(io, NORMAL_MANIFEST);
        // SAFETY: createRawApiRecoveryManifest produced this private version-2 storage envelope.
        const storedManifest = JSON.parse(await io.readFile(reference.argument.slice(1))) as StoredManifestV2;
        const bodyPath = storedManifest.body_reference?.path;
        expect(bodyPath).toBeDefined();
        io.files.set(bodyPath ?? '', 'changed body');

        await expect(readRawApiRecoveryManifest(io, reference.argument.slice(1), reference.sha256)).rejects.toMatchObject({
            code: 'CLI_RECOVERY_INPUT_CHANGED',
            exitCode: 3,
        });
    });

    it('keeps the decoded body sidecar at the 16 MiB UTF-8 cap through fake IO', async () => {
        const oversizedBody = `${'a'.repeat(MAX_REQUEST_INPUT_BYTES)}a`;
        const bodyPath = '/workspace/oversized-body.json';
        const rawManifest = createStoredManifest({
            path: bodyPath,
            sha256: calculateRecoveryInputSha256(oversizedBody),
        });
        const io = createTestCliIo({
            files: { 'manifest.json': rawManifest, [bodyPath]: oversizedBody },
        });

        await expect(readRawApiRecoveryManifest(io, 'manifest.json', calculateRecoveryInputSha256(rawManifest))).rejects.toMatchObject({
            code: 'CLI_REQUEST_INPUT_TOO_LARGE',
            exitCode: 3,
            safeDetails: {
                maximum_bytes: MAX_REQUEST_INPUT_BYTES,
                received_bytes: MAX_REQUEST_INPUT_BYTES + 1,
            },
        });
    });

    it('uses process IO without following a manifest symlink or reading a non-regular manifest path', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-raw-replay-types-'));
        try {
            const io = createProcessCliIo(() => undefined);
            const rawManifest = JSON.stringify(NORMAL_MANIFEST);
            const regularPath = path.join(root, 'normal.json');
            const symlinkPath = path.join(root, 'linked.json');
            const directoryPath = path.join(root, 'directory.json');
            await writeFile(regularPath, rawManifest, 'utf8');
            await symlink(regularPath, symlinkPath);
            await mkdir(directoryPath);

            await expect(readRawApiRecoveryManifest(io, regularPath, calculateRecoveryInputSha256(rawManifest))).resolves.toEqual(
                NORMAL_MANIFEST,
            );
            await expect(readRawApiRecoveryManifest(io, symlinkPath, 'a'.repeat(64))).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_SYMLINK_REJECTED',
                exitCode: 3,
            });
            await expect(readRawApiRecoveryManifest(io, directoryPath, 'a'.repeat(64))).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
                exitCode: 3,
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('creates and reads separate mode-0600 manifest and body files through process IO', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-raw-replay-storage-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = root;
        try {
            const io = createProcessCliIo(() => undefined);
            const reference = await createRawApiRecoveryManifest(io, NORMAL_MANIFEST);
            const manifestPath = reference.argument.slice(1);
            // SAFETY: createRawApiRecoveryManifest produced this private version-2 storage envelope.
            const storedManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as StoredManifestV2;
            const bodyPath = storedManifest.body_reference?.path ?? '';

            expect((await stat(manifestPath)).mode & 0o777).toBe(0o600);
            expect((await stat(bodyPath)).mode & 0o777).toBe(0o600);
            expect(await readFile(bodyPath, 'utf8')).toBe(NORMAL_MANIFEST.body);
            await expect(readRawApiRecoveryManifest(io, manifestPath, reference.sha256)).resolves.toEqual(NORMAL_MANIFEST);
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });

    it('does not follow a body sidecar symlink through process IO', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-raw-replay-body-link-'));
        try {
            const io = createProcessCliIo(() => undefined);
            const body = 'private body';
            const bodyPath = path.join(root, 'body.json');
            const linkedBodyPath = path.join(root, 'linked-body.json');
            const manifestPath = path.join(root, 'manifest.json');
            await writeFile(bodyPath, body, 'utf8');
            await symlink(bodyPath, linkedBodyPath);
            const rawManifest = createStoredManifest({ path: linkedBodyPath, sha256: calculateRecoveryInputSha256(body) });
            await writeFile(manifestPath, rawManifest, 'utf8');

            await expect(readRawApiRecoveryManifest(io, manifestPath, calculateRecoveryInputSha256(rawManifest))).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_SYMLINK_REJECTED',
                exitCode: 3,
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('does not remove a lexically cache-contained replay through a symlinked cache ancestor', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-raw-replay-cleanup-link-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        const linkedCacheHome = path.join(root, 'linked-cache');
        process.env.XDG_CACHE_HOME = linkedCacheHome;
        try {
            const externalCacheHome = path.join(root, 'external-cache');
            const externalReplayDirectory = path.join(externalCacheHome, 'modem', 'replay');
            const externalManifestPath = path.join(externalReplayDirectory, 'manifest.json');
            await mkdir(externalReplayDirectory, { recursive: true });
            await writeFile(externalManifestPath, '{}', 'utf8');
            await symlink(externalCacheHome, linkedCacheHome);
            const lexicalManifestPath = path.join(linkedCacheHome, 'modem', 'replay', 'manifest.json');

            await expect(
                removeRawApiRecoveryReplay(
                    createProcessCliIo(() => undefined),
                    {
                        manifest: NORMAL_MANIFEST,
                        secureArtifactPaths: [lexicalManifestPath],
                    },
                ),
            ).rejects.toMatchObject({ code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED' });
            await expect(readFile(externalManifestPath, 'utf8')).resolves.toBe('{}');
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });

    it('enforces manifest and body-sidecar byte limits through process IO', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-raw-replay-limits-'));
        try {
            const io = createProcessCliIo(() => undefined);
            const oversizedManifestPath = path.join(root, 'oversized-manifest.json');
            const oversizedBodyPath = path.join(root, 'oversized-body.json');
            const bodyManifestPath = path.join(root, 'body-manifest.json');
            await writeFile(oversizedManifestPath, '', 'utf8');
            await truncate(oversizedManifestPath, MAX_RAW_API_RECOVERY_MANIFEST_BYTES + 1);

            await expect(readRawApiRecoveryManifest(io, oversizedManifestPath, 'a'.repeat(64))).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_TOO_LARGE',
                exitCode: 3,
            });

            await writeFile(oversizedBodyPath, '', 'utf8');
            await truncate(oversizedBodyPath, MAX_REQUEST_INPUT_BYTES + 1);
            const rawManifest = createStoredManifest({ path: oversizedBodyPath, sha256: 'a'.repeat(64) });
            await writeFile(bodyManifestPath, rawManifest, 'utf8');
            await expect(readRawApiRecoveryManifest(io, bodyManifestPath, calculateRecoveryInputSha256(rawManifest))).rejects.toMatchObject(
                {
                    code: 'CLI_REQUEST_INPUT_TOO_LARGE',
                    exitCode: 3,
                    safeDetails: { maximum_bytes: MAX_REQUEST_INPUT_BYTES },
                },
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it('classifies a cleaned-up emitted manifest as a stable unreadable replay file', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-raw-replay-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = root;
        try {
            const io = createProcessCliIo(() => undefined);
            const missingPath = path.join(root, 'modem', 'replay', `${'a'.repeat(64)}.json`);

            await expect(readRawApiRecoveryManifest(io, missingPath, 'a'.repeat(64))).rejects.toMatchObject({
                code: 'CLI_API_REPLAY_FILE_UNREADABLE',
                exitCode: 3,
            });
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });
});

/** Serializes a valid version-2 envelope around one test body reference. */
function createStoredManifest(bodyReference: StoredBodyReference): string {
    return JSON.stringify({
        version: 2,
        method: NORMAL_MANIFEST.method,
        path: NORMAL_MANIFEST.path,
        query: NORMAL_MANIFEST.query,
        headers: NORMAL_MANIFEST.headers,
        body_reference: bodyReference,
        automatic_idempotency: NORMAL_MANIFEST.automatic_idempotency,
    });
}
