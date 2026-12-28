import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runModemCli } from '../cli.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { FakeModem } from '../testing/fake-modem.ts';

const EMAIL = 'ada@example.test';
const processIo = createProcessCliIo(() => undefined);

/** Parses the envelope a command wrote, for assertions that read its fields. */
function parseEnvelope(text: string): any {
    return JSON.parse(text);
}

/**
 * The CLI against the fake Modem and a real, empty home directory. Ownership, permissions and links exist only on
 * a real filesystem, and the CLI checks them only for the real process environment, which is pointed there.
 */
async function createRealHome(options: { readonly linked?: boolean } = {}) {
    const root = await mkdtemp(path.join(tmpdir(), 'modem-stored-state-'));
    onTestFinished(async () => {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    });
    const directory = path.join(root, 'home');
    await mkdir(directory);
    const home = options.linked === true ? path.join(root, 'link') : directory;
    if (options.linked === true) await symlink(directory, home, 'dir');
    for (const name of Object.keys(process.env)) if (name.startsWith('MODEM_')) vi.stubEnv(name, undefined);
    vi.stubEnv('HOME', home);
    vi.stubEnv('MODEM_TELEMETRY', '0');

    const fake = new FakeModem();
    const run = async (...argv: string[]) => {
        const stdout: string[] = [];
        const io = {
            ...processIo,
            stdoutIsTTY: false,
            stderrIsTTY: false,
            stdinIsTTY: false,
            writeStdout: (text: string) => stdout.push(text),
            writeStderr: () => undefined,
        };
        const exitCode = await runModemCli(argv, { io, fetchImplementation: fake.fetch });
        return { exitCode, envelope: parseEnvelope(stdout.join('')) };
    };
    const signIn = async () => {
        const started = await run('auth', 'login', '--email', EMAIL, '--no-wait');
        expect(started.envelope).toMatchObject({ ok: true });
        return run('auth', 'login', '--resume', '--code', fake.approveClaim());
    };
    return { root, home, fake, run, signIn, credentialPath: path.join(home, '.modem', 'credentials.json') };
}

describe.runIf(process.platform !== 'win32')('stored state on a real filesystem', () => {
    it('revokes a sign-in other users could read when logging out, though it refuses to use it', async () => {
        const world = await createRealHome();
        await world.signIn();
        await chmod(world.credentialPath, 0o644);

        const refused = await world.run('auth', 'status');
        const result = await world.run('auth', 'logout');

        expect(refused.envelope.error).toMatchObject({ code: 'CLI_AUTH_REQUIRED', details: { reason: 'unprotected' } });
        expect(result.envelope.data).toEqual({ removed: true, revoked: true });
        expect(world.fake.revokedSessions).toHaveLength(1);
        expect(await readdir(path.dirname(world.credentialPath))).toEqual([]);
    });

    it('revokes a sign-in other users could read when a new one replaces it', async () => {
        const world = await createRealHome();
        await world.signIn();
        await chmod(world.credentialPath, 0o644);

        expect((await world.signIn()).exitCode).toBe(0);

        expect(world.fake.revokedSessions).toHaveLength(1);
        expect((await stat(world.credentialPath)).mode & 0o777).toBe(0o600);
        expect((await world.run('auth', 'status')).exitCode).toBe(0);
    });

    it('signs in when the home directory itself is a link', async () => {
        const world = await createRealHome({ linked: true });

        expect((await world.signIn()).exitCode).toBe(0);

        expect((await world.run('auth', 'status')).envelope.data).toMatchObject({ person: { email: EMAIL } });
    });

    it('names a linked credential directory before it registers anything', async () => {
        const world = await createRealHome();
        const elsewhere = path.join(world.root, 'elsewhere');
        await mkdir(elsewhere);
        await symlink(elsewhere, path.join(world.home, '.modem'), 'dir');

        const result = await world.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(result.envelope.error).toMatchObject({
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
            message: expect.stringContaining(`${path.join(world.home, '.modem')} is a symbolic link`),
        });
        expect(world.fake.requests).toEqual([]);
        expect(await readdir(elsewhere)).toEqual([]);
    });

    it.each([
        ['the stored choice', ['config.json']],
        ['its settings', ['profiles', 'second', 'profile.json']],
    ])('refuses a chosen profile when other users can read %s, until it is repaired as the failure says', async (_name, segments) => {
        const world = await createRealHome();
        await world.run('profile', 'add', 'second', '--app-url', 'https://preview.example.test', '--use');
        const filePath = path.join(world.home, '.modem', ...segments);
        await chmod(filePath, 0o644);

        const refused = await world.run('auth', 'status');

        expect(refused.exitCode).toBe(3);
        expect(refused.envelope.error).toMatchObject({
            code: 'CLI_PROFILE_UNUSABLE',
            message: expect.stringContaining(`chmod 600 ${filePath}`),
            details: { path: filePath, reason: 'unprotected' },
        });
        await chmod(filePath, 0o600);
        expect((await world.run('profile', 'list')).envelope.data).toMatchObject({ active: 'second' });
    });

    it('never replaces a profile whose settings other users can read', async () => {
        const world = await createRealHome();
        await world.run('profile', 'add', 'second');
        const settings = path.join(world.home, '.modem', 'profiles', 'second', 'profile.json');
        await writeFile(settings, '{}');
        await chmod(settings, 0o644);

        expect((await world.run('profile', 'add', 'second')).envelope.error).toMatchObject({ code: 'CLI_PROFILE_EXISTS' });
    });
});
