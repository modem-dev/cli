import { resolveModemOrigins } from '../auth/cli-config.ts';
import { acquireCredentialLock } from '../auth/credential-store.ts';
import { setActiveProfile } from '../auth/profile-context.ts';
import { extractProfileFlag } from '../auth/profile-store.ts';
import { TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { createCliHarness } from '../testing/cli-harness.ts';

const PROFILE_DIRECTORY = `${TEST_CLI_HOME}/.modem/profiles/local`;
const LOCAL_ENDPOINTS = [
    '--app-url',
    'http://localhost:3000',
    '--api-url',
    'http://localhost:8787/v1',
    '--mcp-url',
    'http://localhost:8788/mcp',
];
const LOCAL_ENVIRONMENT = {
    MODEM_APP_URL: 'https://app.modem.dev',
    MODEM_API_URL: 'https://api.modem.dev/v1',
    MODEM_MCP_URL: 'https://mcp.modem.dev/mcp',
};

describe('modem profile add / list / show', () => {
    it('creates a profile with its own endpoints and leaves the default profile where it was', async () => {
        const harness = createCliHarness();
        const before = harness.io.files.get(TEST_CLI_CREDENTIAL_PATH);

        const added = await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS);
        const listed = await harness.run('profile', 'list');

        expect(added.exitCode).toBe(0);
        expect(added.data()).toEqual({
            name: 'local',
            active: false,
            app_url: 'http://localhost:3000/',
            api_url: 'http://localhost:8787/v1',
            mcp_url: 'http://localhost:8788/mcp',
            signed_in: false,
        });
        expect(listed.data()).toEqual({
            active: 'default',
            selected_by: 'default',
            profiles: [
                {
                    name: 'default',
                    active: true,
                    app_url: 'https://app.modem.dev/',
                    api_url: 'https://api.modem.dev/v1/',
                    mcp_url: 'https://mcp.modem.dev/mcp',
                    signed_in: true,
                },
                expect.objectContaining({ name: 'local', active: false, signed_in: false }),
            ],
        });
        expect(harness.io.files.get(TEST_CLI_CREDENTIAL_PATH)).toBe(before);
        expect(harness.fake.requests).toEqual([]);
    });

    it('fills an endpoint that was left out with production', async () => {
        const harness = createCliHarness({ signedIn: false });

        const added = await harness.run('profile', 'add', 'preview', '--app-url', 'https://preview.example.test');

        expect(added.data()).toMatchObject({
            app_url: 'https://preview.example.test/',
            api_url: 'https://api.modem.dev/v1/',
            mcp_url: 'https://mcp.modem.dev/mcp',
        });
    });

    it.each([
        ['an http endpoint off localhost', ['--api-url', 'http://api.example.test/v1'], 'CLI_ORIGIN_OVERRIDE_INVALID'],
        ['an endpoint carrying credentials', ['--app-url', 'https://user:pw@example.test'], 'CLI_ORIGIN_OVERRIDE_INVALID'],
    ])('refuses %s and stores nothing', async (_label, endpoints, code) => {
        const harness = createCliHarness({ signedIn: false });

        const result = await harness.run('profile', 'add', 'bad', ...endpoints);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe(code);
        expect([...harness.io.files.keys()].filter((path) => path.includes('/profiles/'))).toEqual([]);
    });

    it.each([
        ['default', 'CLI_PROFILE_RESERVED'],
        ['../escape', 'CLI_PROFILE_NAME_INVALID'],
        ['Has Spaces', 'CLI_PROFILE_NAME_INVALID'],
    ])('refuses the name %s', async (name, code) => {
        const result = await createCliHarness({ signedIn: false }).run('profile', 'add', name);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe(code);
    });

    it('never overwrites an existing profile', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS);

        const again = await harness.run('profile', 'add', 'local', '--app-url', 'https://elsewhere.example.test');

        expect(again.exitCode).toBe(3);
        expect(again.envelope()).toMatchObject({
            error: { code: 'CLI_PROFILE_EXISTS' },
            next_steps: [{ argv: ['modem', 'profile', 'show', 'local'] }],
        });
        expect(JSON.parse(harness.io.files.get(`${PROFILE_DIRECTORY}/profile.json`) ?? '')).toMatchObject({
            app_url: 'http://localhost:3000/',
        });
    });

    it('shows the active profile by default, and renders a table marking the active one on a terminal', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS);

        const shown = await harness.run('profile', 'show');
        const listed = await harness.run('--profile', 'local', 'profile', 'list');

        expect(shown.stdout).toBe(
            [
                'Profile: default (active, selected by default)',
                'Dashboard: https://app.modem.dev/',
                'API: https://api.modem.dev/v1/',
                'MCP: https://mcp.modem.dev/mcp',
                'Signed in: yes',
                '',
            ].join('\n'),
        );
        expect(listed.stdout).toBe(
            [
                'PROFILE  ACTIVE  SIGNED IN  DASHBOARD               API',
                'default          yes        https://app.modem.dev/  https://api.modem.dev/v1/',
                'local    active  no         http://localhost:3000/  http://localhost:8787/v1',
                '',
            ].join('\n'),
        );
    });
});

describe('modem profile: selecting the active profile', () => {
    it('prefers --profile, then MODEM_PROFILE, then `profile use`, then default', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS);
        await harness.run('profile', 'add', 'preview', '--app-url', 'https://preview.example.test');
        const activeOf = async (...argv: string[]): Promise<[unknown, unknown]> => {
            const data = (await harness.run(...argv, 'profile', 'list')).data();
            return [data.active, data.selected_by];
        };

        expect(await activeOf()).toEqual(['default', 'default']);
        await harness.run('profile', 'use', 'local');
        expect(await activeOf()).toEqual(['local', 'config']);
        Object.assign(harness.io, { env: { ...harness.io.env, MODEM_PROFILE: 'preview' } });
        expect(await activeOf()).toEqual(['preview', 'environment']);
        expect(await activeOf('--profile', 'local')).toEqual(['local', 'flag']);
        expect(await activeOf('--profile=default')).toEqual(['default', 'flag']);
    });

    it('accepts --profile after the command as well as before it', async () => {
        expect(extractProfileFlag(['status', '--profile', 'local', '--json'])).toEqual({ argv: ['status', '--json'], profile: 'local' });
        expect(extractProfileFlag(['--profile=local', 'status'])).toEqual({ argv: ['status'], profile: 'local' });
        expect(extractProfileFlag(['api', 'GET', '/topics', '--', '--profile', 'x'])).toEqual({
            argv: ['api', 'GET', '/topics', '--', '--profile', 'x'],
        });
    });

    it('fails clearly for a profile that does not exist, and for --profile without a name', async () => {
        const harness = createCliHarness();

        const unknown = await harness.run('--profile', 'nope', 'status');
        const missingValue = await harness.run('status', '--profile');

        expect(unknown.exitCode).toBe(3);
        expect(unknown.envelope()).toMatchObject({
            error: { code: 'CLI_PROFILE_UNKNOWN', details: { profile: 'nope' } },
            next_steps: [{ argv: ['modem', 'profile', 'list'] }],
        });
        expect(missingValue.envelope().error?.code).toBe('CLI_OPTION_VALUE_REQUIRED');
        expect(harness.fake.requests).toEqual([]);
    });

    it('lets the profile commands run when MODEM_PROFILE names a profile that does not exist yet', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_PROFILE: 'local' } } });

        const added = await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS);

        expect(added.exitCode).toBe(0);
        expect((await harness.run('profile', 'show')).data()).toMatchObject({ name: 'local', active: true, selected_by: 'environment' });
    });

    it('`profile use default` goes back to production', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS, '--use');
        expect((await harness.run('profile', 'list')).data().active).toBe('local');

        await harness.run('profile', 'use', 'default');

        expect((await harness.run('profile', 'list')).data().active).toBe('default');
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/config.json`)).toBe(false);
    });
});

describe('modem profile: separate sign-ins', () => {
    /** A named profile whose endpoints are the fake's, so both profiles can be exercised against one server. */
    async function createTwoProfileHarness() {
        const harness = createCliHarness();
        await harness.run(
            'profile',
            'add',
            'second',
            '--app-url',
            LOCAL_ENVIRONMENT.MODEM_APP_URL,
            '--api-url',
            LOCAL_ENVIRONMENT.MODEM_API_URL,
            '--mcp-url',
            LOCAL_ENVIRONMENT.MODEM_MCP_URL,
        );
        return harness;
    }

    it('keeps each profile signed in on its own: credentials, organization and pending sign-in', async () => {
        const harness = await createTwoProfileHarness();
        const defaultCredential = harness.io.files.get(TEST_CLI_CREDENTIAL_PATH);
        harness.fake.memberships.push({
            id: 'org_2',
            workosOrganizationId: 'org_01GLOBEX',
            slug: 'globex',
            name: 'Globex',
            role: 'member',
        });

        const signedOut = await harness.run('--profile', 'second', 'auth', 'status');
        expect(signedOut.exitCode).toBe(2);

        const pending = await harness.run('--profile', 'second', 'auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');
        expect(pending.data()).toMatchObject({ status: 'pending' });
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/profiles/second/pending-login.json`)).toBe(true);
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/pending-login.json`)).toBe(false);

        // The person chooses Globex in the browser for this profile's sign-in.
        await harness.run('--profile', 'second', 'auth', 'login', '--resume', '--code', harness.fake.approveClaim('globex'), '--json');

        expect(JSON.parse(harness.io.files.get(`${TEST_CLI_HOME}/.modem/profiles/second/credentials.json`) ?? '')).toMatchObject({
            person: { workos_organization_id: 'org_01GLOBEX' },
        });
        // The default profile's sign-in and selection are untouched.
        expect(harness.io.files.get(TEST_CLI_CREDENTIAL_PATH)).toBe(defaultCredential);
        expect((await harness.run('auth', 'status')).data()).toMatchObject({ organization: { slug: 'acme' } });
        expect((await harness.run('--profile', 'second', 'auth', 'status')).data()).toMatchObject({ organization: { slug: 'globex' } });
    });

    it('signing out of one profile leaves the other signed in', async () => {
        const harness = await createTwoProfileHarness();
        await harness.run('--profile', 'second', 'auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');
        await harness.run('--profile', 'second', 'auth', 'login', '--resume', '--code', harness.fake.approveClaim(), '--json');

        const out = await harness.run('--profile', 'second', 'auth', 'logout');

        expect(out.data()).toMatchObject({ removed: true });
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/profiles/second/credentials.json`)).toBe(false);
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(true);
    });

    it('sends a profile sign-in only to that profile endpoints, and environment overrides still win', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS);
        setActiveProfile(harness.io, {
            name: 'local',
            selectedBy: 'flag',
            origins: { app_url: 'http://localhost:3000/', api_url: 'http://localhost:8787/v1', mcp_url: 'http://localhost:8788/mcp' },
        });

        expect(resolveModemOrigins(harness.io)).toMatchObject({
            appUrl: new URL('http://localhost:3000/'),
            apiUrl: new URL('http://localhost:8787/v1/'),
            mcpUrl: new URL('http://localhost:8788/mcp'),
        });
        Object.assign(harness.io, { env: { ...harness.io.env, MODEM_API_URL: 'http://localhost:9999/v1' } });
        expect(resolveModemOrigins(harness.io).apiUrl.toString()).toBe('http://localhost:9999/v1/');
        expect(resolveModemOrigins(harness.io).appUrl.toString()).toBe('http://localhost:3000/');
    });

    it('takes the refresh lock per profile, so one profile refreshing never blocks another', async () => {
        const harness = await createTwoProfileHarness();

        const releaseDefault = await acquireCredentialLock(harness.io, harness.clock);
        setActiveProfile(harness.io, { name: 'second', selectedBy: 'flag' });
        const releaseSecond = await acquireCredentialLock(harness.io, harness.clock);

        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/credentials.lock`)).toBe(true);
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/profiles/second/credentials.lock`)).toBe(true);
        // Neither acquisition had to wait for the other.
        expect(harness.clock.sleeps).toEqual([]);
        await releaseSecond();
        await releaseDefault();
    });

    it('shows the profile in status only when it is not default', async () => {
        const harness = await createTwoProfileHarness();

        const named = await harness.run('--profile', 'second', 'status');
        const standard = await harness.run('status');

        expect(named.data()).toMatchObject({ profile: 'second', auth: { state: 'signed_out' } });
        expect(standard.data()).not.toHaveProperty('profile');
        expect(standard.data()).toMatchObject({ auth: { state: 'signed_in' } });
    });
});

describe('modem profile remove', () => {
    it('removes a signed-out profile, its pending sign-in, and a stored choice that pointed at it', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: LOCAL_ENVIRONMENT } });
        await harness.run('profile', 'add', 'second', '--use');
        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/profiles/second/pending-login.json`)).toBe(true);

        const removed = await harness.run('profile', 'remove', 'second');

        expect(removed.data()).toEqual({ name: 'second', removed: true, active_reset_to_default: true });
        expect([...harness.io.files.keys()].filter((path) => path.includes('/profiles/second/'))).toEqual([]);
        expect((await harness.run('profile', 'list')).data()).toMatchObject({ active: 'default', profiles: [{ name: 'default' }] });
    });

    it('refuses a profile that is still signed in, with the command that signs it out', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: LOCAL_ENVIRONMENT } });
        await harness.run('profile', 'add', 'second');
        await harness.run('--profile', 'second', 'auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');
        await harness.run('--profile', 'second', 'auth', 'login', '--resume', '--code', harness.fake.approveClaim(), '--json');

        const refused = await harness.run('profile', 'remove', 'second');

        expect(refused.exitCode).toBe(3);
        expect(refused.envelope()).toMatchObject({
            error: { code: 'CLI_PROFILE_SIGNED_IN' },
            next_steps: [{ argv: ['modem', '--profile', 'second', 'auth', 'logout'] }],
        });
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/profiles/second/credentials.json`)).toBe(true);
    });

    it('refuses to remove default or a profile that does not exist', async () => {
        const harness = createCliHarness();

        expect((await harness.run('profile', 'remove', 'default')).envelope().error?.code).toBe('CLI_PROFILE_RESERVED');
        expect((await harness.run('profile', 'remove', 'ghost')).envelope().error?.code).toBe('CLI_PROFILE_UNKNOWN');
    });
});

describe('modem profile: results', () => {
    it('reads as sentences on a terminal', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        await harness.run('profile', 'add', 'staging', '--use');

        expect((await harness.run('profile', 'remove', 'staging')).stdout).toBe(
            'Removed profile staging. The active profile is now default.\n',
        );
        await harness.run('profile', 'add', 'other');
        expect((await harness.run('profile', 'remove', 'other')).stdout).toBe('Removed profile other.\n');
    });

    it.each([
        ['add', ['profile', 'add', 'staging']],
        ['use', ['profile', 'use', 'local']],
        ['remove', ['profile', 'remove', 'local']],
    ])('`profile %s` says it was applied when only its result could not be delivered', async (_name, argv) => {
        const harness = createCliHarness();
        await harness.run('profile', 'add', 'local');

        // No jq on this machine: the change is made, the projection is not.
        const result = await harness.run(...argv, '--jq', '.data');

        expect(result.exitCode).not.toBe(0);
        expect(result.envelope().error?.details).toMatchObject({ local_state_outcome: 'applied' });
    });

    it.each(['', '../x', 'Staging', 'a b'])('refuses the name %j', async (name) => {
        const harness = createCliHarness();
        const before = [...harness.io.files.keys()];

        expect((await harness.run('profile', 'add', name)).exitCode).toBe(3);
        expect([...harness.io.files.keys()]).toEqual(before);
    });
});

describe('a chosen profile that cannot be used', () => {
    const CONFIG_PATH = `${TEST_CLI_HOME}/.modem/config.json`;
    const SETTINGS_PATH = `${PROFILE_DIRECTORY}/profile.json`;

    async function createHarnessUsingLocal() {
        const harness = createCliHarness();
        await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS, '--use');
        return harness;
    }

    it.each([
        ['the stored choice is damaged', CONFIG_PATH, '{"active_profile":', 'modem profile use <name>'],
        ['the profile’s settings are damaged', SETTINGS_PATH, '{}', 'modem profile add local'],
        [
            'the profile’s settings name an unsafe endpoint',
            SETTINGS_PATH,
            JSON.stringify({ app_url: 'http://example.test', api_url: 'https://example.test/v1', mcp_url: 'https://example.test/mcp' }),
            'modem profile add local',
        ],
    ])('fails, sending nothing, when %s', async (_name, path, contents, repair) => {
        const harness = await createHarnessUsingLocal();
        harness.io.files.set(path, contents);

        const result = await harness.run('integrations', 'list');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_PROFILE_UNUSABLE',
            message: expect.stringContaining(repair),
            details: { path, reason: 'invalid' },
        });
        expect(harness.fake.requests).toEqual([]);
    });

    it('fails as for an unknown profile when the chosen one is gone', async () => {
        const harness = await createHarnessUsingLocal();
        harness.io.files.delete(SETTINGS_PATH);

        const result = await harness.run('integrations', 'list');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_PROFILE_UNKNOWN', details: { profile: 'local' } });
        expect(harness.fake.requests).toEqual([]);
    });

    it('is repaired by the command the failure names', async () => {
        const harness = await createHarnessUsingLocal();
        harness.io.files.set(SETTINGS_PATH, '{}');
        harness.io.files.set(CONFIG_PATH, 'not json');

        expect((await harness.run('profile', 'show', 'local')).envelope().error?.code).toBe('CLI_PROFILE_UNUSABLE');
        expect((await harness.run('profile', 'add', 'local', ...LOCAL_ENDPOINTS)).exitCode).toBe(0);
        expect((await harness.run('profile', 'use', 'local')).exitCode).toBe(0);

        expect((await harness.run('profile', 'list')).data()).toMatchObject({ active: 'local', selected_by: 'config' });
    });

    it('can be removed', async () => {
        const harness = await createHarnessUsingLocal();
        harness.io.files.set(SETTINGS_PATH, '{}');

        expect((await harness.run('profile', 'remove', 'local')).data()).toMatchObject({ removed: true, active_reset_to_default: true });
        expect((await harness.run('auth', 'status')).exitCode).toBe(0);
    });

    it('can be left, signed in to a server that is gone, with `auth logout --local`', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: LOCAL_ENVIRONMENT } });
        await harness.run('profile', 'add', 'second', '--use');
        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim());
        harness.fake.failNext('/oauth2/revoke', () => new Response('gone', { status: 502 }), 10);
        expect((await harness.run('auth', 'logout')).exitCode).toBe(1);

        expect((await harness.run('auth', 'logout', '--local')).exitCode).toBe(0);

        expect((await harness.run('profile', 'remove', 'second')).exitCode).toBe(0);
    });
});
