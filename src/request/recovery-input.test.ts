import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTestCliIo } from '../core/test-cli-io.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import {
    assertRecoveryInputSha256,
    assertRecoveryArtifactFresh,
    calculateRecoveryInputSha256,
    createRecoveryInputReference,
    removeRecoveryInputReference,
} from './recovery-input.ts';

describe('recovery input references', () => {
    it('binds an existing file by absolute path and digest without copying its contents', async () => {
        const io = createTestCliIo({ cwd: '/workspace', files: { 'input.json': '{"token":"secret"}' } });
        const contents = await io.readFile('input.json');

        const reference = await createRecoveryInputReference(io, '@input.json', contents);

        expect(reference).toEqual({
            argument: '@/workspace/input.json',
            sha256: calculateRecoveryInputSha256(contents),
            storage: 'digest-bound-source',
        });
        expect(io.files.size).toBe(1);
    });

    it('materializes inline and stdin bytes in a private artifact instead of stdout argv', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' } });
        const contents = '{"signed_url":"https://example.test/?token=secret"}';

        const reference = await createRecoveryInputReference(io, '-', contents);

        expect(reference.storage).toBe('secure-artifact');
        expect(reference.argument).toMatch(/^@\/home\/test\/\.cache\/modem\/replay\/[0-9a-f]{64}\.json$/u);
        expect(await io.readFile(reference.argument.slice(1))).toBe(contents);
        expect(JSON.stringify(reference)).not.toContain('token=secret');
    });

    it('removes registered private sidecars without exposing their paths in serialized output', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' } });
        const sidecar = await createRecoveryInputReference(io, '-', 'private body');
        const reference = await createRecoveryInputReference(io, '-', '{"version":2}', {
            cleanupReferences: [sidecar],
        });

        expect(JSON.stringify(reference)).not.toContain(sidecar.argument);
        await removeRecoveryInputReference(io, reference);
        expect(io.files.has(reference.argument.slice(1))).toBe(false);
        expect(io.files.has(sidecar.argument.slice(1))).toBe(false);
    });

    it('rejects changed bytes before replay execution', () => {
        const reviewed = '{"name":"reviewed"}';
        const expectedSha256 = calculateRecoveryInputSha256(reviewed);

        expect(() => assertRecoveryInputSha256('{"name":"changed"}', expectedSha256, 'Request body')).toThrow(
            expect.objectContaining({ code: 'CLI_RECOVERY_INPUT_CHANGED' }),
        );
    });

    it('ignores cleanup races between concurrent replay artifact creators', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-recovery-race-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = root;
        try {
            const replayDirectory = path.join(root, 'modem', 'replay');
            await mkdir(replayDirectory, { recursive: true });
            const expiredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000);
            await Promise.all(
                Array.from({ length: 32 }, async (_value, index) => {
                    const expiredPath = path.join(replayDirectory, `expired-${index}.json`);
                    await writeFile(expiredPath, '{}');
                    await utimes(expiredPath, expiredAt, expiredAt);
                }),
            );
            const io = createProcessCliIo(() => undefined);

            const references = await Promise.all(
                Array.from({ length: 16 }, (_value, index) => createRecoveryInputReference(io, '-', JSON.stringify({ request: index }))),
            );

            expect(references).toHaveLength(16);
            expect(references.every(({ storage }) => storage === 'secure-artifact')).toBe(true);
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });

    it('does not expire a lexically cache-contained artifact through a symlinked cache ancestor', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-recovery-expiry-link-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        const linkedCacheHome = path.join(root, 'linked-cache');
        process.env.XDG_CACHE_HOME = linkedCacheHome;
        try {
            const externalCacheHome = path.join(root, 'external-cache');
            const externalReplayDirectory = path.join(externalCacheHome, 'modem', 'replay');
            const externalArtifactPath = path.join(externalReplayDirectory, 'expired.json');
            await mkdir(externalReplayDirectory, { recursive: true });
            await writeFile(externalArtifactPath, '{}');
            const expiredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000);
            await utimes(externalArtifactPath, expiredAt, expiredAt);
            await symlink(externalCacheHome, linkedCacheHome);
            const lexicalArtifactPath = path.join(linkedCacheHome, 'modem', 'replay', 'expired.json');

            await expect(
                assertRecoveryArtifactFresh(
                    createProcessCliIo(() => undefined),
                    lexicalArtifactPath,
                ),
            ).rejects.toMatchObject({
                code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
            });
            await expect(readFile(externalArtifactPath, 'utf8')).resolves.toBe('{}');
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });

    it.each(['XDG cache', 'HOME cache', 'temporary cache'] as const)(
        'rejects a missing %s beneath a symlinked parent before artifact creation',
        async (source) => {
            const root = await mkdtemp(path.join(tmpdir(), 'modem-recovery-missing-cache-link-'));
            const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
            const previousHome = process.env.HOME;
            const previousTemporaryDirectory = process.env.TMPDIR;
            try {
                const externalParent = path.join(root, 'external-parent');
                const linkedParent = path.join(root, 'linked-parent');
                await mkdir(externalParent);
                await symlink(externalParent, linkedParent);
                delete process.env.XDG_CACHE_HOME;
                if (source === 'XDG cache') process.env.XDG_CACHE_HOME = path.join(linkedParent, 'missing', 'cache');
                if (source === 'HOME cache') process.env.HOME = path.join(linkedParent, 'missing', 'home');
                if (source === 'temporary cache') {
                    delete process.env.HOME;
                    process.env.TMPDIR = path.join(linkedParent, 'missing', 'temporary');
                }
                const io = createProcessCliIo(() => undefined);

                await expect(createRecoveryInputReference(io, '-', '{}')).rejects.toMatchObject({
                    code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
                });
            } finally {
                if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
                else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
                if (previousHome === undefined) delete process.env.HOME;
                else process.env.HOME = previousHome;
                if (previousTemporaryDirectory === undefined) delete process.env.TMPDIR;
                else process.env.TMPDIR = previousTemporaryDirectory;
                await rm(root, { recursive: true, force: true });
            }
        },
    );

    it('writes process-backed replay artifacts with mode 0600', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-recovery-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = root;
        try {
            const io = createProcessCliIo(() => undefined);
            const reference = await createRecoveryInputReference(io, '{"secret":"value"}', '{"secret":"value"}');
            const artifactPath = reference.argument.slice(1);

            expect((await stat(artifactPath)).mode & 0o777).toBe(0o600);
            expect(await readFile(artifactPath, 'utf8')).toBe('{"secret":"value"}');
            await chmod(artifactPath, 0o644);
            await createRecoveryInputReference(io, '{"secret":"value"}', '{"secret":"value"}');
            expect((await stat(artifactPath)).mode & 0o777).toBe(0o600);
            await writeFile(path.join(root, 'unrelated'), 'safe');
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });
});
