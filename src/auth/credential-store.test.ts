import { access, mkdir, mkdtemp, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { createTestCliIo, TEST_CLI_API_KEY, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { deleteStoredCredential, readStoredCredential, resolveCredentialFilePath, writeStoredCredential } from './credential-store.ts';

describe('credential store', () => {
    it('round-trips exactly one api_key field through an atomic write', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        await writeStoredCredential(io, TEST_CLI_API_KEY);

        expect(JSON.parse(io.files.get(TEST_CLI_CREDENTIAL_PATH) ?? '')).toEqual({ api_key: TEST_CLI_API_KEY });
        expect([...io.files.keys()]).toEqual([TEST_CLI_CREDENTIAL_PATH]);
        expect(await readStoredCredential(io)).toEqual({ api_key: TEST_CLI_API_KEY });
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

        await writeStoredCredential(observedIo, TEST_CLI_API_KEY);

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

        await writeStoredCredential(io, TEST_CLI_API_KEY);
        expect((await stat(credentialDirectory)).mode & 0o777).toBe(0o700);
        expect((await stat(credentialPath)).mode & 0o777).toBe(0o600);
        expect(await readdir(credentialDirectory)).toEqual(['credentials.json']);
        expect(await readStoredCredential(io)).toEqual({ api_key: TEST_CLI_API_KEY });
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

        await expect(writeStoredCredential(io, TEST_CLI_API_KEY)).rejects.toMatchObject({ code: 'CLI_CREDENTIAL_WRITE_FAILED' });
        expect((await stat(unrelatedDirectory)).mode & 0o777).toBe(0o755);
        await expect(access(path.join(unrelatedDirectory, 'credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' });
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

    it('deletes the stored credential and reports whether one was present', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        expect(await deleteStoredCredential(io)).toBe(false);
        await writeStoredCredential(io, TEST_CLI_API_KEY);
        expect(await deleteStoredCredential(io)).toBe(true);
        expect(await readStoredCredential(io)).toBeUndefined();
        expect(await deleteStoredCredential(io)).toBe(false);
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

        expect(await readStoredCredential(io)).toBeUndefined();
    });

    it('returns no credential when the file is missing', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        expect(await readStoredCredential(io)).toBeUndefined();
    });

    it.each([
        ['', 'empty string', /api_key must be a modem_-prefixed key/u],
        ['modem_', 'nothing after the prefix', /api_key must be a modem_-prefixed key/u],
        ['sk_abc', 'wrong prefix', /api_key must be a modem_-prefixed key/u],
        ['modem_bad\rheader', 'control character', /api_key contains invalid control characters/u],
    ])('rejects an invalid API key (%s) before writing', async (invalidApiKey, _reason, expectedMessage) => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        await expect(writeStoredCredential(io, invalidApiKey)).rejects.toThrow(expectedMessage);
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

        await expect(writeStoredCredential(failingIo, TEST_CLI_API_KEY)).rejects.toMatchObject({ code: 'CLI_CREDENTIAL_WRITE_FAILED' });
        expect(await readStoredCredential(io)).toEqual({ api_key: 'modem_previous' });
        expect([...io.files.keys()]).toEqual([TEST_CLI_CREDENTIAL_PATH]);
    });

    it('surfaces a clear error when the credential cannot be written', async () => {
        const io = {
            ...createTestCliIo({ env: { HOME: TEST_CLI_HOME } }),
            writeFile: async () => {
                throw new Error('EROFS: read-only file system');
            },
        };

        await expect(writeStoredCredential(io, TEST_CLI_API_KEY)).rejects.toMatchObject({
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
            safeDetails: { path: TEST_CLI_CREDENTIAL_PATH },
        });
    });
});
