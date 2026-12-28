import { access, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { createTestCliIo, TEST_CLI_API_KEY, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { deleteStoredCredential, readStoredCredential, resolveCredentialFilePath, writeStoredCredential } from './credential-store.ts';

describe('credential store', () => {
    it('round-trips exactly one api_key field through an atomic write', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        await writeStoredCredential(io, { api_key: TEST_CLI_API_KEY });

        expect(JSON.parse(io.files.get(TEST_CLI_CREDENTIAL_PATH) ?? '')).toEqual({ api_key: TEST_CLI_API_KEY });
        expect([...io.files.keys()]).toEqual([TEST_CLI_CREDENTIAL_PATH]);
        expect(await readStoredCredential(io)).toEqual({ status: 'ok', credential: { api_key: TEST_CLI_API_KEY } });
    });

    it('writes the temporary file at 0600 and creates the credential directory at 0700', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });
        const writes: { path: string; mode?: number }[] = [];
        const directories: { path: string; mode?: number }[] = [];
        const observedIo = {
            ...io,
            mkdir: async (directoryPath: string, options?: { mode?: number }) => {
                directories.push({ path: directoryPath, mode: options?.mode });
                await io.mkdir(directoryPath, options);
            },
            writeFile: async (filePath: string, contents: string, options?: { mode?: number }) => {
                writes.push({ path: filePath, mode: options?.mode });
                await io.writeFile(filePath, contents, options);
            },
        };

        await writeStoredCredential(observedIo, { api_key: TEST_CLI_API_KEY });

        expect(directories).toEqual([{ path: `${TEST_CLI_HOME}/.modem`, mode: 0o700 }]);
        expect(writes).toHaveLength(1);
        expect(writes[0]?.path).toMatch(/^\/home\/test\/\.modem\/credentials\.json\.tmp-/u);
        expect(writes[0]?.mode).toBe(0o600);
    });

    it.runIf(process.platform !== 'win32')('enforces directory and file modes with real filesystem IO', async () => {
        const temporaryHome = await mkdtemp(path.join(tmpdir(), 'modem-credential-store-'));
        onTestFinished(async () => rm(temporaryHome, { recursive: true, force: true }));
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, env: { HOME: temporaryHome }, cwd: () => temporaryHome };
        const credentialDirectory = path.join(temporaryHome, '.modem');
        const credentialPath = path.join(credentialDirectory, 'credentials.json');
        await mkdir(credentialDirectory, { mode: 0o755 });

        await writeStoredCredential(io, { api_key: TEST_CLI_API_KEY });
        expect((await stat(credentialDirectory)).mode & 0o777).toBe(0o700);
        expect((await stat(credentialPath)).mode & 0o777).toBe(0o600);
        expect(await readdir(credentialDirectory)).toEqual(['credentials.json']);
        expect(await readStoredCredential(io)).toEqual({ status: 'ok', credential: { api_key: TEST_CLI_API_KEY } });
    });

    it.runIf(process.platform !== 'win32')('rejects a credential-directory symlink without chmodding or writing its target', async () => {
        const temporaryRoot = await mkdtemp(path.join(tmpdir(), 'modem-credential-link-'));
        onTestFinished(async () => rm(temporaryRoot, { recursive: true, force: true }));
        const temporaryHome = path.join(temporaryRoot, 'home');
        const unrelatedDirectory = path.join(temporaryRoot, 'unrelated');
        await mkdir(temporaryHome);
        await mkdir(unrelatedDirectory, { mode: 0o755 });
        await symlink(unrelatedDirectory, path.join(temporaryHome, '.modem'), 'dir');
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, env: { HOME: temporaryHome }, cwd: () => temporaryHome };

        await expect(writeStoredCredential(io, { api_key: TEST_CLI_API_KEY })).rejects.toMatchObject({
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
        });
        expect((await stat(unrelatedDirectory)).mode & 0o777).toBe(0o755);
        await expect(access(path.join(unrelatedDirectory, 'credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.runIf(process.platform !== 'win32')('refuses a symlinked credential file instead of reading through it', async () => {
        const temporaryRoot = await mkdtemp(path.join(tmpdir(), 'modem-credential-read-link-'));
        onTestFinished(async () => rm(temporaryRoot, { recursive: true, force: true }));
        const temporaryHome = path.join(temporaryRoot, 'home');
        await mkdir(path.join(temporaryHome, '.modem'), { recursive: true, mode: 0o700 });
        const plantedCredential = path.join(temporaryRoot, 'planted.json');
        await writeFile(plantedCredential, JSON.stringify({ api_key: 'modem_planted_key' }), { mode: 0o600 });
        await symlink(plantedCredential, path.join(temporaryHome, '.modem', 'credentials.json'));
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, env: { HOME: temporaryHome }, cwd: () => temporaryHome };

        // Following the link would send a key from a file the CLI was pointed at, not one it stored.
        expect(await readStoredCredential(io)).toEqual({ status: 'error', reason: 'insecure' });
    });

    it.runIf(process.platform !== 'win32')('refuses a credential other local users can read', async () => {
        const temporaryHome = await mkdtemp(path.join(tmpdir(), 'modem-credential-mode-'));
        onTestFinished(async () => rm(temporaryHome, { recursive: true, force: true }));
        const credentialDirectory = path.join(temporaryHome, '.modem');
        await mkdir(credentialDirectory, { mode: 0o700 });
        const credentialPath = path.join(credentialDirectory, 'credentials.json');
        await writeFile(credentialPath, JSON.stringify({ api_key: TEST_CLI_API_KEY }), { mode: 0o644 });
        // The owner and permission checks only run against the real process environment, so this test
        // points the real HOME at the scratch tree rather than overriding `env` on a copied IO object.
        const previousHome = process.env.HOME;
        process.env.HOME = temporaryHome;
        onTestFinished(() => {
            if (previousHome === undefined) delete process.env.HOME;
            else process.env.HOME = previousHome;
        });
        const io = createProcessCliIo(() => undefined);

        expect(await readStoredCredential(io)).toEqual({ status: 'error', reason: 'unprotected' });

        // Login repairs it in place, so the reason is one the CLI offers executable recovery for.
        await writeStoredCredential(io, { api_key: TEST_CLI_API_KEY });
        expect((await stat(credentialPath)).mode & 0o777).toBe(0o600);
        expect(await readStoredCredential(io)).toEqual({ status: 'ok', credential: { api_key: TEST_CLI_API_KEY } });
    });

    it('classifies a symlinked credential path as insecure rather than reading it', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { '/elsewhere/planted.json': JSON.stringify({ api_key: 'modem_planted_key' }) },
        });
        io.links.set(TEST_CLI_CREDENTIAL_PATH, '/elsewhere/planted.json');

        expect(await readStoredCredential(io)).toEqual({ status: 'error', reason: 'insecure' });
    });

    it.runIf(process.platform !== 'win32')('refuses to delete through a real symlinked credential directory', async () => {
        const temporaryRoot = await mkdtemp(path.join(tmpdir(), 'modem-credential-unlink-'));
        onTestFinished(async () => rm(temporaryRoot, { recursive: true, force: true }));
        const temporaryHome = path.join(temporaryRoot, 'home');
        const unrelatedDirectory = path.join(temporaryRoot, 'unrelated');
        await mkdir(temporaryHome);
        await mkdir(unrelatedDirectory, { mode: 0o700 });
        const plantedCredential = path.join(unrelatedDirectory, 'credentials.json');
        await writeFile(plantedCredential, JSON.stringify({ api_key: TEST_CLI_API_KEY }), { mode: 0o600 });
        await symlink(unrelatedDirectory, path.join(temporaryHome, '.modem'), 'dir');
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, env: { HOME: temporaryHome }, cwd: () => temporaryHome };

        await expect(deleteStoredCredential(io)).rejects.toMatchObject({ code: 'CLI_CREDENTIAL_PATH_UNSAFE' });
        // Logout removed nothing through the link, so the file outside the trusted path survives.
        await access(plantedCredential);
    });

    it('resolves the credential path under HOME, never XDG_CONFIG_HOME', () => {
        const io = createTestCliIo({ env: { XDG_CONFIG_HOME: '/xdg/config', HOME: TEST_CLI_HOME } });

        expect(resolveCredentialFilePath(io)).toBe(TEST_CLI_CREDENTIAL_PATH);
    });

    it('requires HOME and never falls back to the working directory', async () => {
        const io = createTestCliIo({ env: {}, cwd: '/workspace/project' });

        expect(() => resolveCredentialFilePath(io)).toThrow(expect.objectContaining({ code: 'CLI_HOME_REQUIRED' }));
        await expect(readStoredCredential(io)).rejects.toMatchObject({ code: 'CLI_HOME_REQUIRED' });
    });

    it('uses the account’s own home directory when HOME is unset or blank, as in a native Windows shell', () => {
        for (const env of [{}, { HOME: ' ' }]) {
            expect(resolveCredentialFilePath(createTestCliIo({ env, accountHome: '/users/ada' }))).toBe(
                '/users/ada/.modem/credentials.json',
            );
        }
    });

    it('deletes the stored credential and reports whether one was present', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        expect(await deleteStoredCredential(io)).toBe(false);
        await writeStoredCredential(io, { api_key: TEST_CLI_API_KEY });
        expect(await deleteStoredCredential(io)).toBe(true);
        expect(await readStoredCredential(io)).toEqual({ status: 'error', reason: 'missing' });
        expect(await deleteStoredCredential(io)).toBe(false);
    });

    it('refuses to delete a credential through a symlinked directory ancestor', async () => {
        const base = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({ api_key: TEST_CLI_API_KEY }) },
        });
        const io = {
            ...base,
            inspectPath: async (candidate: string) =>
                candidate.endsWith('/.modem') ? ({ kind: 'symlink', target: '/elsewhere' } as const) : base.inspectPath(candidate),
        };

        await expect(deleteStoredCredential(io)).rejects.toMatchObject({ code: 'CLI_CREDENTIAL_PATH_UNSAFE' });
        // The credential is left in place rather than deleted through the unsafe path.
        expect(io.files.get(TEST_CLI_CREDENTIAL_PATH)).toBeDefined();
    });

    it.each([
        ['', 'empty'],
        ['{"api_key":"modem_abc"', 'malformed JSON'],
        [JSON.stringify({ api_key: 'not-a-modem-key' }), 'wrong API key prefix'],
        [JSON.stringify({ api_key: 'modem_bad\nheader' }), 'control character'],
        [JSON.stringify({ api_key: 'modem_valid', version: 1 }), 'legacy version field'],
        [JSON.stringify({ api_key: 'modem_valid', base_url: 'https://example.com/v1' }), 'extra field'],
    ])('treats a credential with %s as invalid (%s)', async (serialized) => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [TEST_CLI_CREDENTIAL_PATH]: serialized },
        });

        expect(await readStoredCredential(io)).toEqual({ status: 'error', reason: 'invalid' });
    });

    it('returns no credential when the file is missing', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        expect(await readStoredCredential(io)).toEqual({ status: 'error', reason: 'missing' });
    });

    it.each([
        ['', 'empty string', /api_key must be a modem_-prefixed key/u],
        ['modem_', 'nothing after the prefix', /api_key must be a modem_-prefixed key/u],
        ['sk_abc', 'wrong prefix', /api_key must be a modem_-prefixed key/u],
        ['modem_bad\rheader', 'control character', /api_key contains invalid control characters/u],
    ])('rejects an invalid API key (%s) before writing', async (invalidApiKey, _reason, expectedMessage) => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        await expect(writeStoredCredential(io, { api_key: invalidApiKey })).rejects.toThrow(expectedMessage);
        expect(io.files.size).toBe(0);
    });

    it('preserves the previous credential and removes the temporary file when atomic rename fails', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({ api_key: 'modem_previous' }) },
        });
        const failingIo = {
            ...io,
            renameFile: async () => {
                throw new Error('ENOSPC: no space left on device');
            },
        };

        await expect(writeStoredCredential(failingIo, { api_key: TEST_CLI_API_KEY })).rejects.toMatchObject({
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
        });
        expect(await readStoredCredential(io)).toEqual({ status: 'ok', credential: { api_key: 'modem_previous' } });
        expect([...io.files.keys()]).toEqual([TEST_CLI_CREDENTIAL_PATH]);
    });

    it('surfaces a clear error when the credential cannot be written', async () => {
        const io = {
            ...createTestCliIo({ env: { HOME: TEST_CLI_HOME } }),
            writeFile: async () => {
                throw new Error('EROFS: read-only file system');
            },
        };

        await expect(writeStoredCredential(io, { api_key: TEST_CLI_API_KEY })).rejects.toMatchObject({
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
            message: expect.stringContaining('EROFS'),
            safeDetails: { path: TEST_CLI_CREDENTIAL_PATH, reason: 'EROFS: read-only file system' },
        });
    });
});
