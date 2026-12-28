import { runModemCli } from '../cli.ts';
import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { createCliHarness, type CliHarness } from '../testing/cli-harness.ts';
import { onboardingEvents, TELEMETRY_NOTICE } from './onboarding-telemetry.ts';

const TELEMETRY_STATE_PATH = `${TEST_CLI_HOME}/.modem/telemetry.json`;
/** A person who types the code the first claim's page shows, so one command finishes the sign-in. */
const PERSON_WITH_CODE = { stdinIsTTY: true, answers: ['BCDF-GHJK'] };
const WIZARD_TERMINAL = { stdinIsTTY: true, stdoutIsTTY: true };

/** The event names the fake received, in order. */
function eventNames(harness: CliHarness): string[] {
    return harness.fake.telemetryEvents.map((event) => event.event);
}

/** A fetch that answers the events endpoint itself and passes every other request to the fake. */
function withEventsEndpoint(harness: CliHarness, respond: () => Promise<Response>) {
    const calls = { count: 0 };
    const fetch: CliFetch = (input, init) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!url.endsWith('/api/cli/events')) return harness.fake.fetch(input, init);
        calls.count += 1;
        return respond();
    };
    return { fetch, calls };
}

describe('onboarding telemetry: what is sent and when', () => {
    it('sends each sign-in event once, in order, and shares one run id across a --no-wait / --resume split', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });

        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');
        expect(eventNames(harness)).toEqual(['login_started']);
        await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim(), '--json');

        expect(eventNames(harness)).toEqual(['login_started', 'login_completed']);
        const [started, completed] = harness.fake.telemetryEvents;
        expect(started).toEqual({
            run_id: expect.stringMatching(/^[0-9a-f-]{36}$/u),
            event: 'login_started',
            cli_version: MODEM_CLI_VERSION,
            os: 'linux',
            properties: { no_wait: true },
            authorization: null,
        });
        expect(completed?.properties).toEqual({ resumed: true });
        expect(new Set(harness.fake.telemetryEvents.map((event) => event.run_id)).size).toBe(1);
    });

    it('never sends a credential: access tokens stay in the memory of the command that minted them', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true, io: PERSON_WITH_CODE });
        harness.fake.autoApproveClaims = true;

        await harness.run('auth', 'login', '--email', 'ada@example.test', '--json');
        await harness.run('init');

        expect(eventNames(harness)).toContain('login_completed');
        expect(harness.fake.telemetryEvents.every((event) => event.authorization === null)).toBe(true);
        expect(harness.fake.requestsTo('/api/cli/events').every((request) => !/fake_(signature|assertion)|cat_/u.test(request.body))).toBe(
            true,
        );
    });

    it('records a refused sign-in by its stable code, never by the server description', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });
        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');
        harness.fake.denyClaim();

        const result = await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK', '--json');

        expect(result.exitCode).toBe(2);
        expect(harness.fake.telemetryEvents.at(-1)).toMatchObject({
            event: 'login_failed',
            properties: { code: 'CLI_LOGIN_DENIED' },
        });
        expect(JSON.stringify(harness.fake.telemetryEvents)).not.toContain('ada@example.test');
    });

    it('records an integration connect from start to connected, and a wait that runs out', async () => {
        const connected = createCliHarness({ telemetry: true });
        connected.fake.connectAfterListReads = { slug: 'slack', reads: 2 };
        await connected.run('integrations', 'connect', 'slack', '--json');
        expect(connected.fake.telemetryEvents.map((event) => [event.event, event.properties])).toEqual([
            ['integration_connect_started', { integration: 'slack', no_wait: false }],
            ['integration_connected', { integration: 'slack', already_connected: false }],
        ]);

        const timedOut = createCliHarness({ telemetry: true });
        const result = await timedOut.run('integrations', 'connect', 'slack', '--timeout', '10', '--json');
        expect(result.exitCode).toBe(6);
        expect(timedOut.fake.telemetryEvents.map((event) => [event.event, event.properties])).toEqual([
            ['integration_connect_started', { integration: 'slack', no_wait: false }],
            ['integration_connect_timed_out', { integration: 'slack' }],
        ]);
    });

    it('records the end of a split connect when the later check first sees it connected', async () => {
        const harness = createCliHarness({ telemetry: true });
        await harness.run('integrations', 'connect', 'slack', '--no-wait', '--json');
        harness.fake.connectIntegration('slack');

        await harness.run('integrations', 'connect', 'slack', '--no-open', '--json');

        expect(harness.fake.telemetryEvents.map((event) => [event.event, event.properties])).toEqual([
            ['integration_connect_started', { integration: 'slack', no_wait: true }],
            ['integration_connected', { integration: 'slack', already_connected: true }],
        ]);
    });

    it('records an MCP registration and a skill install only when they change something', async () => {
        const harness = createCliHarness({ telemetry: true });

        await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user', '--json');
        await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user', '--json');
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');

        expect(harness.fake.telemetryEvents.map((event) => [event.event, event.properties])).toEqual([
            ['mcp_installed', { host: 'cursor', user_scope: true }],
            ['skill_installed', { host: 'claude', user_scope: true }],
        ]);
    });

    it('names only an agent the server knows: the portable .agents skill target is sent without a host', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });

        await harness.run('skill', 'install', '--scope', 'user', '--host', 'agents');

        expect(harness.fake.telemetryEvents.map((event) => [event.event, event.properties])).toEqual([
            ['skill_installed', { user_scope: true }],
        ]);
    });

    it('sends init_started for the guide with the detected agent, and nothing else', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true, io: { env: { CLAUDECODE: '1' } } });

        const result = await harness.run('init');

        expect(result.stdout).toContain('# Set up Modem from a coding agent');
        expect(harness.fake.telemetryEvents).toEqual([
            expect.objectContaining({ event: 'init_started', agent_host: 'claude', properties: { interactive: false } }),
        ]);
        expect(harness.fake.requests.map((request) => request.path)).toEqual(['/api/cli/events']);
    });

    it('sends setup_completed once for a setup it saw start, and not for a bare status afterwards', async () => {
        const harness = createCliHarness({ telemetry: true });
        await harness.run('integrations', 'connect', 'slack', '--no-wait', '--json');
        harness.fake.connectIntegration('slack');

        await harness.run('status', '--json');
        await harness.run('status', '--json');

        expect(eventNames(harness)).toEqual(['integration_connect_started', 'setup_completed']);
        expect(harness.fake.telemetryEvents.at(-1)?.properties).toEqual({ connected_count: 1 });
        expect(JSON.parse(harness.io.files.get(TELEMETRY_STATE_PATH) ?? '')).toEqual({ notice_shown: true });
    });

    it('sends nothing from status when no setup was started here', async () => {
        const harness = createCliHarness({ telemetry: true });
        harness.fake.connectIntegration('slack');

        await harness.run('status', '--json');

        expect(harness.fake.telemetryEvents).toEqual([]);
        expect(harness.io.files.has(TELEMETRY_STATE_PATH)).toBe(false);
    });

    it('covers the whole interactive setup with one run id and only known events', async () => {
        const harness = createCliHarness({
            signedIn: false,
            telemetry: true,
            io: { ...WIZARD_TERMINAL, answers: ['ada@example.test', 'BCDF-GHJK', 'slack', '', 'claude', 'cursor'] },
        });
        harness.fake.autoApproveClaims = true;
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(eventNames(harness)).toEqual([
            'init_started',
            'login_started',
            'login_completed',
            'integration_connect_started',
            'integration_connected',
            'skill_installed',
            'mcp_installed',
            'setup_completed',
        ]);
        expect(new Set(harness.fake.telemetryEvents.map((event) => event.run_id)).size).toBe(1);
        expect(eventNames(harness).every((name) => onboardingEvents.some((known) => known === name))).toBe(true);
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.claude/skills/modem-cli/.modem-skill.json`)).toBe(true);
    });

    it('never puts a name, email, organization name, URL, path or token in a payload', async () => {
        const harness = createCliHarness({
            signedIn: false,
            telemetry: true,
            io: { ...WIZARD_TERMINAL, answers: ['ada@example.test', 'BCDF-GHJK', 'slack', '', 'claude', 'cursor'] },
        });
        harness.fake.autoApproveClaims = true;
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };
        await harness.run('init');

        const allowedProperties = new Set([
            'integration',
            'host',
            'code',
            'interactive',
            'no_wait',
            'resumed',
            'already_connected',
            'user_scope',
            'connected_count',
        ]);
        const bodies = harness.fake.requests.filter((request) => request.path === '/api/cli/events').map((request) => request.body);
        expect(bodies).toHaveLength(8);
        for (const body of bodies) {
            for (const forbidden of ['ada@example.test', 'Ada', 'Acme', 'acme', 'http', TEST_CLI_HOME, 'fake_signature', 'WDJB']) {
                expect(body).not.toContain(forbidden);
            }
        }
        for (const event of harness.fake.telemetryEvents) {
            expect(Object.keys(event.properties ?? {}).filter((key) => !allowedProperties.has(key))).toEqual([]);
        }
    });
});

describe('onboarding telemetry: the sign-in link', () => {
    /** The sign-in link a run printed to stderr. */
    function signInLink(stderr: string): URL {
        const link = /https:\/\/app\.modem\.dev\/cli\/agent-claim\?\S+/u.exec(stderr)?.[0];
        if (link === undefined) throw new Error(`no sign-in link in: ${stderr}`);
        return new URL(link);
    }

    it("names the CLI campaign, the terminal, the run id its events use and the version, after AuthKit's token", async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });

        const result = await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');

        const link = new URL(String(result.data().verification_url));
        const runId = harness.fake.telemetryEvents[0]?.run_id;
        expect(runId).toMatch(/^[0-9a-f-]{36}$/u);
        expect([...link.searchParams]).toEqual([
            ['token', expect.stringMatching(/^cat_attempt_\d+$/u)],
            ['utm_source', 'modem_cli'],
            ['utm_medium', 'cli'],
            ['utm_campaign', 'agent_sign_in'],
            ['utm_content', 'terminal'],
            ['run_id', runId],
            ['cli_version', MODEM_CLI_VERSION],
        ]);
        expect(`${link.origin}${link.pathname}`).toBe('https://app.modem.dev/cli/agent-claim');
        await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim(), '--json');
        expect(new Set(harness.fake.telemetryEvents.map((event) => event.run_id))).toEqual(new Set([runId]));
    });

    it('decorates a re-minted link the same way, with one token, the new one', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });
        const started = await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');
        const firstToken = new URL(String(started.data().verification_url)).searchParams.get('token');
        harness.clock.advance(6 * 60 * 1000);

        const renewed = await harness.run('auth', 'login', '--resume', '--no-wait', '--json');

        const link = new URL(String(renewed.data().verification_url));
        expect(link.searchParams.getAll('token')).toEqual([expect.stringMatching(/^cat_attempt_\d+$/u)]);
        expect(link.searchParams.get('token')).not.toBe(firstToken);
        expect(link.searchParams.get('run_id')).toBe(harness.fake.telemetryEvents[0]?.run_id);
        expect(link.searchParams.getAll('utm_source')).toEqual(['modem_cli']);
    });

    it('names the detected coding agent', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true, io: { env: { CLAUDECODE: '1' } } });

        const result = await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');

        const link = new URL(String(result.data().verification_url));
        expect(link.searchParams.get('utm_content')).toBe('claude');
        expect(link.searchParams.get('agent_host')).toBe('claude');
    });

    it('carries the run id the setup started under when init signs the person in', async () => {
        const harness = createCliHarness({
            signedIn: false,
            telemetry: true,
            io: { ...WIZARD_TERMINAL, answers: ['ada@example.test', 'BCDF-GHJK', 'slack', '', 'claude', 'cursor'] },
        });
        harness.fake.autoApproveClaims = true;
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        const result = await harness.run('init');

        expect(eventNames(harness)[0]).toBe('init_started');
        expect(signInLink(result.stderr).searchParams.get('run_id')).toBe(harness.fake.telemetryEvents[0]?.run_id);
        expect(new Set(harness.fake.telemetryEvents.map((event) => event.run_id)).size).toBe(1);
    });

    it('adds nothing to a claim page on another origin', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });
        harness.fake.claimPageOrigin = 'https://authkit.modem.test';

        const result = await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');

        expect(result.data().verification_url).toMatch(/^https:\/\/authkit\.modem\.test\/cli\/agent-claim\?token=cat_attempt_\d+$/u);
    });

    it.each([
        ['MODEM_TELEMETRY=0', { MODEM_TELEMETRY: '0' }],
        ['DO_NOT_TRACK=1', { DO_NOT_TRACK: '1' }],
    ])("carries only AuthKit's token with %s", async (_label, env) => {
        const harness = createCliHarness({ signedIn: false, telemetry: true, io: { env: { CLAUDECODE: '1', ...env } } });

        const result = await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json');

        expect(result.data().verification_url).toMatch(/^https:\/\/app\.modem\.dev\/cli\/agent-claim\?token=cat_attempt_\d+$/u);
        expect(harness.io.files.has(TELEMETRY_STATE_PATH)).toBe(false);
    });
});

describe('onboarding telemetry: notice and opt-outs', () => {
    it('prints the notice on stderr the first time only, and never on stdout', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });

        const first = await harness.run('init');
        const second = await harness.run('init');

        expect(first.stderr).toBe(TELEMETRY_NOTICE);
        expect(first.stdout).not.toContain(TELEMETRY_NOTICE.trim());
        expect(second.stderr).toBe('');
        expect(TELEMETRY_NOTICE).toContain('MODEM_TELEMETRY=0');
        expect(TELEMETRY_NOTICE).toContain('DO_NOT_TRACK=1');
    });

    it.each([
        ['DO_NOT_TRACK=1', { DO_NOT_TRACK: '1' }],
        ['DO_NOT_TRACK=true', { DO_NOT_TRACK: 'true' }],
        ['MODEM_TELEMETRY=0', { MODEM_TELEMETRY: '0' }],
        ['MODEM_TELEMETRY=false', { MODEM_TELEMETRY: 'false' }],
    ])('sends nothing, stores nothing and prints no notice with %s', async (_label, env) => {
        const harness = createCliHarness({ signedIn: false, telemetry: true, io: { ...PERSON_WITH_CODE, env } });
        harness.fake.autoApproveClaims = true;

        const login = await harness.run('auth', 'login', '--email', 'ada@example.test', '--json');
        await harness.run('init');

        expect(login.exitCode).toBe(0);
        expect(harness.fake.telemetryEvents).toEqual([]);
        expect(harness.fake.requests.some((request) => request.path === '/api/cli/events')).toBe(false);
        expect(harness.io.files.has(TELEMETRY_STATE_PATH)).toBe(false);
        expect(login.stderr).not.toContain('records setup progress');
    });

    it('stays on when DO_NOT_TRACK is 0', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true, io: { env: { DO_NOT_TRACK: '0' } } });

        await harness.run('init');

        expect(eventNames(harness)).toEqual(['init_started']);
    });

    it('sends nothing when an API key in the environment authenticates (CI)', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });
        const env = { ...harness.io.env, MODEM_API_KEY: harness.fake.apiKey };
        const io = Object.assign(harness.io, { env });

        await runModemCli(['integrations', 'connect', 'slack', '--no-wait', '--json'], { io, fetchImplementation: harness.fake.fetch });
        await runModemCli(['status', '--json'], { io, fetchImplementation: harness.fake.fetch });

        expect(harness.fake.telemetryEvents).toEqual([]);
        expect(harness.fake.requests.every((request) => request.path !== '/api/cli/events')).toBe(true);
    });

    it('sends nothing from commands outside onboarding', async () => {
        const harness = createCliHarness({ telemetry: true });

        await harness.run('integrations', 'list', '--json');
        await harness.run('mcp', 'tools', '--json');
        await harness.run('auth', 'status', '--json');
        await harness.run('ask', 'What changed?', '--no-wait', '--json');

        expect(harness.fake.telemetryEvents).toEqual([]);
    });
});

describe('onboarding telemetry: a broken endpoint changes nothing', () => {
    it.each([400, 413, 415, 500])(
        'gives the same result and exit code when the endpoint answers %i, and stops after the first failure',
        async (status) => {
            const baseline = createCliHarness({ signedIn: false, io: PERSON_WITH_CODE });
            baseline.fake.autoApproveClaims = true;
            const expected = await baseline.run('auth', 'login', '--email', 'ada@example.test', '--json');

            const harness = createCliHarness({ signedIn: false, telemetry: true, io: PERSON_WITH_CODE });
            harness.fake.autoApproveClaims = true;
            const endpoint = withEventsEndpoint(harness, async () => new Response('boom', { status }));
            const stdoutStart = harness.io.stdout.length;
            const exitCode = await runModemCli(['auth', 'login', '--email', 'ada@example.test', '--json'], {
                io: harness.io,
                fetchImplementation: endpoint.fetch,
                clock: harness.clock,
            });

            expect(exitCode).toBe(expected.exitCode);
            expect(harness.io.stdout.slice(stdoutStart).join('')).toBe(expected.stdout);
            // Three events were recorded; after the first one failed the rest were not attempted.
            expect(endpoint.calls.count).toBe(1);
        },
    );

    it('gives the same result when the endpoint cannot be reached at all', async () => {
        const harness = createCliHarness({ telemetry: true });
        const endpoint = withEventsEndpoint(harness, async () => {
            throw new TypeError('fetch failed');
        });

        const exitCode = await runModemCli(['integrations', 'connect', 'slack', '--no-wait', '--json'], {
            io: harness.io,
            fetchImplementation: endpoint.fetch,
            clock: harness.clock,
        });

        expect(exitCode).toBe(0);
        expect(JSON.parse(harness.io.stdout.join(''))).toMatchObject({ ok: true, data: { status: 'pending', slug: 'slack' } });
        expect(endpoint.calls.count).toBe(1);
    });

    it('bounds every request with an abort signal, so a hanging endpoint cannot hold the command', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });
        const signals: (AbortSignal | undefined)[] = [];
        const fetch: CliFetch = (input, init) => {
            if (input.toString().endsWith('/api/cli/events')) signals.push(init?.signal ?? undefined);
            return harness.fake.fetch(input, init);
        };

        await runModemCli(['init'], { io: harness.io, fetchImplementation: fetch, clock: harness.clock });

        expect(signals).toHaveLength(1);
        expect(signals[0]).toBeInstanceOf(AbortSignal);
    });
});

describe('onboarding telemetry: the state file', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;

    it('starts a new journey after a week, without repeating the notice', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });
        await harness.run('init');
        harness.clock.advance(6 * DAY_MS);
        await harness.run('init');
        harness.clock.advance(2 * DAY_MS);
        const later = await harness.run('init');

        const runIds = harness.fake.telemetryEvents.map((event) => event.run_id);
        expect(runIds[1]).toBe(runIds[0]);
        expect(runIds[2]).not.toBe(runIds[0]);
        expect(later.stderr).toBe('');
    });

    it('that cannot be written costs the events, never the command or its sign-in link', async () => {
        const harness = createCliHarness({ signedIn: false, telemetry: true });
        const io = {
            ...harness.io,
            writeFile: async (file: string, contents: string, options?: { readonly mode?: number }) => {
                if (file.includes('telemetry')) throw new Error('EROFS');
                await harness.io.writeFile(file, contents, options);
            },
            createExclusiveFile: async (file: string, contents: string, options?: { readonly mode?: number }) => {
                if (file.includes('telemetry')) throw new Error('EROFS');
                return harness.io.createExclusiveFile(file, contents, options);
            },
        };

        const exitCode = await runModemCli(['auth', 'login', '--email', 'ada@example.test', '--no-wait', '--json'], {
            io,
            fetchImplementation: harness.fake.fetch,
            clock: harness.clock,
        });

        expect(exitCode).toBe(0);
        expect(JSON.parse(harness.io.stdout.join(''))).toMatchObject({
            ok: true,
            data: { verification_url: expect.stringContaining('/cli/agent-claim?token=') },
        });
        expect(harness.fake.telemetryEvents).toEqual([]);
    });
});
