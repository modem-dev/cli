import { CliExit } from '../core/cli-errors.ts';
import { createTestCliIo, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME, type TestCliIo } from '../core/test-cli-io.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import { createCliHarness, type CliHarness } from '../testing/cli-harness.ts';
import { resolveCliSession, type CliSession } from './cli-session.ts';
import {
    createSignedInTestState,
    createTestAccessToken,
    createTestClock,
    jsonResponse,
    recordRequest,
    TEST_AUTHKIT_ENDPOINTS,
    TEST_CLOCK_START_MS,
    withTestTokenEndpoint,
    type RecordedRequest,
    type TestCliClock,
} from './test-person-session.ts';

const WHOAMI_URL = 'https://api.modem.dev/v1/whoami';
const MCP_URL = 'https://mcp.modem.dev/mcp';
const LOCK_PATH = `${TEST_CLI_HOME}/.modem/credentials.lock`;

/** Sends one GET through a session, as every command does. */
async function sendWhoami(session: CliSession): Promise<Response> {
    return session.fetch(WHOAMI_URL, { method: 'GET', headers: { Accept: 'application/json' } });
}

/** Reads the stored person credential straight from the fake file map. */
function storedPerson(io: TestCliIo) {
    const contents = io.files.get(TEST_CLI_CREDENTIAL_PATH);
    return contents === undefined ? undefined : parseJson(contents).person;
}

function dependenciesFor(io: TestCliIo, fetchImplementation: CliFetch, clock: TestCliClock) {
    return { io, fetchImplementation, clock };
}

/** The session a signed-in harness's next command would run with. */
function sessionOf(harness: CliHarness): Promise<CliSession> {
    return resolveCliSession({ io: harness.io, fetchImplementation: harness.fake.fetch, clock: harness.clock });
}

/** Sends one MCP `initialize` through a session, as `modem mcp` and `modem ask` start. */
async function sendMcpInitialize(session: CliSession): Promise<Response> {
    return session.fetch(MCP_URL, {
        method: 'POST',
        headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
        }),
    });
}

/**
 * A stub `fetch` whose protected-resource metadata `metadata` answers, recording the form of every token
 * exchange; everything else answers `{}`.
 */
function recordingExchanges(metadata: (url: URL) => Response) {
    const exchanges: URLSearchParams[] = [];
    const tokenEndpoint = withTestTokenEndpoint(async () => jsonResponse({}));
    const fetchImplementation: CliFetch = async (input, init) => {
        const request = await recordRequest(input, init);
        const url = new URL(request.url);
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return metadata(url);
        if (request.url === TEST_AUTHKIT_ENDPOINTS.token_endpoint) exchanges.push(new URLSearchParams(request.body));
        return tokenEndpoint(input, init);
    };
    return { fetch: fetchImplementation, exchanges };
}

/** Runs `step` and returns the CLI failure it ended with. */
async function failureOf<Result>(step: () => Promise<Result>): Promise<CliExit | undefined> {
    try {
        await step();
    } catch (cause) {
        if (!(cause instanceof CliExit)) throw cause;
        return cause;
    }
    return undefined;
}

describe('resolveCliSession credential sources', () => {
    it('uses MODEM_API_KEY over the stored file', async () => {
        const io = createTestCliIo({
            ...createSignedInTestState(),
            env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'modem_ci_key' },
        });
        const requests: RecordedRequest[] = [];
        const session = await resolveCliSession({
            io,
            fetchImplementation: async (input, init) => {
                requests.push(await recordRequest(input, init));
                return jsonResponse({});
            },
        });

        await sendWhoami(session);

        expect(session.kind).toBe('api_key');
        expect(session.source).toBe('environment');
        expect(requests).toEqual([expect.objectContaining({ authorization: 'Bearer modem_ci_key' })]);
        expect(session.secrets).toEqual(['modem_ci_key']);
    });

    it('refuses a malformed MODEM_API_KEY without offering an interactive login', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'sk_not_modem' } });

        await expect(resolveCliSession({ io, fetchImplementation: fetch })).rejects.toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            exitCode: 2,
            safeDetails: { reason: 'invalid', source: 'environment' },
            nextStep: undefined,
        } satisfies Partial<CliExit>);
    });

    it('refuses an API key file left by CLI 0.2.x without sending the key, and names the sign-in that replaces it', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({ api_key: 'modem_file' }) },
        });
        const requests: RecordedRequest[] = [];

        const failure = await failureOf(() =>
            resolveCliSession({
                io,
                fetchImplementation: async (input, init) => {
                    requests.push(await recordRequest(input, init));
                    return jsonResponse({});
                },
            }),
        );

        expect(failure).toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            exitCode: 2,
            safeDetails: { reason: 'legacy_api_key' },
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login'] },
        });
        expect(failure?.message).toContain('MODEM_API_KEY');
        expect(failure?.message).not.toContain('modem_file');
        expect(requests).toEqual([]);
        // Left where it is: the next sign-in replaces it, and `auth logout` deletes it.
        expect(io.files.get(TEST_CLI_CREDENTIAL_PATH)).toBe(JSON.stringify({ api_key: 'modem_file' }));
    });

    it('prefers MODEM_API_KEY over a legacy key file', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'modem_env' },
            files: { [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({ api_key: 'modem_file' }) },
        });

        const session = await resolveCliSession({ io, fetchImplementation: fetch });

        expect(session).toMatchObject({ kind: 'api_key', source: 'environment', secrets: ['modem_env'] });
        expect(io.stderr).toEqual([]);
    });

    it('treats a sign-in stored by an earlier build, holding an access token rather than an assertion, as invalid', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: {
                [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({
                    person: {
                        app_origin: 'https://app.modem.dev',
                        api_origin: 'https://api.modem.dev',
                        mcp_origin: 'https://mcp.modem.dev',
                        access_token: 'a1',
                        access_token_expires_at: TEST_CLOCK_START_MS,
                        refresh_token: 'r1',
                        organization: { id: 'org_1', slug: 'acme', name: 'Acme' },
                    },
                }),
            },
        });

        await expect(resolveCliSession({ io, fetchImplementation: fetch })).rejects.toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            safeDetails: { reason: 'invalid' },
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login'] },
        });
    });

    it('refuses to attach a credential to a request for another origin', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'modem_ci_key' } });
        const requests: RecordedRequest[] = [];
        const session = await resolveCliSession({
            io,
            fetchImplementation: async (input, init) => {
                requests.push(await recordRequest(input, init));
                return jsonResponse({});
            },
        });

        await expect(session.fetch('https://attacker.example/v1/whoami')).rejects.toMatchObject({
            code: 'CLI_CREDENTIAL_DESTINATION_REFUSED',
        });
        await session.fetch('https://mcp.modem.dev/mcp', { method: 'POST' });
        expect(requests.map((request) => request.url)).toEqual(['https://mcp.modem.dev/mcp']);
    });

    it('sends a person request with a minted access token alone: the organization is the token’s own', async () => {
        const io = createTestCliIo(createSignedInTestState());
        const sent: RecordedRequest[] = [];
        const session = await resolveCliSession(
            dependenciesFor(
                io,
                withTestTokenEndpoint(async (input, init) => {
                    sent.push(await recordRequest(input, init));
                    return jsonResponse({});
                }),
                createTestClock(),
            ),
        );

        await sendWhoami(session);

        expect(sent).toHaveLength(1);
        expect(sent[0]?.authorization).toBe(
            `Bearer ${createTestAccessToken({ expiresAtMs: TEST_CLOCK_START_MS + 5 * 60_000, id: 'token_1' })}`,
        );
        // The access token lives in memory only: the store still holds just the assertion and refresh token.
        expect(storedPerson(io)).not.toHaveProperty('access_token');
    });

    it('never uses a sign-in registered with another AuthKit than MODEM_AUTHKIT_DOMAIN names', async () => {
        const state = createSignedInTestState();
        const io = createTestCliIo({ ...state, env: { ...state.env, MODEM_AUTHKIT_DOMAIN: 'other-env.authkit.app' } });

        await expect(resolveCliSession({ io, fetchImplementation: fetch })).rejects.toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            safeDetails: { reason: 'other_origin' },
        });
    });

    it('never sends a sign-in from one dashboard to another deployment', async () => {
        const state = createSignedInTestState();
        const io = createTestCliIo({ ...state, env: { ...state.env, MODEM_APP_URL: 'http://localhost:3000' } });

        await expect(resolveCliSession({ io, fetchImplementation: fetch })).rejects.toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            safeDetails: { reason: 'other_origin' },
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login'] },
        });
    });
});

describe('agent access tokens', () => {
    it('exchanges the stored assertion at the issuer’s token endpoint with the JWT bearer grant', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);

        const response = await sendWhoami(session);

        expect(response.status).toBe(200);
        const [exchange] = harness.fake.requestsTo('/oauth2/token');
        expect(exchange).toMatchObject({ origin: TEST_AUTHKIT_ENDPOINTS.issuer, authorization: null });
        expect(new URLSearchParams(exchange?.body).get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
        expect(new URLSearchParams(exchange?.body).get('assertion')).toBe(storedPerson(harness.io).assertion);
    });

    it('mints one access token per command and reuses it until shortly before it expires', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);

        await Promise.all([sendWhoami(session), sendWhoami(session)]);
        await sendWhoami(session);
        expect(harness.fake.requestsTo('/oauth2/token')).toHaveLength(1);

        // Access tokens live five minutes; with under a minute left a new one is minted.
        harness.clock.advance(4 * 60_000 + 1);
        await sendWhoami(session);
        expect(harness.fake.requestsTo('/oauth2/token')).toHaveLength(2);
    });

    it('mints a new access token once after a 401 and retries the request with it', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);
        await sendWhoami(session);
        harness.fake.expireAccessTokens();

        const response = await sendWhoami(session);

        expect(response.status).toBe(200);
        expect(harness.fake.requestsTo('/oauth2/token')).toHaveLength(2);
    });

    it('mints one token per server, each for the resource that server’s metadata names', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);

        expect((await sendWhoami(session)).status).toBe(200);
        expect((await sendMcpInitialize(session)).status).toBe(200);
        await sendWhoami(session);
        await sendMcpInitialize(session);

        const exchanges = harness.fake.requestsTo('/oauth2/token').map((request) => new URLSearchParams(request.body).get('resource'));
        expect(exchanges).toEqual(['https://api.modem.dev/v1', MCP_URL]);
        const [v1, mcp] = [harness.fake.requestsTo('/v1/whoami')[0], harness.fake.requestsTo('/mcp')[0]];
        expect(v1?.authorization).not.toBe(mcp?.authorization);
    });

    it('mints for the endpoint itself when it publishes no protected-resource metadata', async () => {
        const state = createSignedInTestState();
        const io = createTestCliIo({ ...state, env: { ...state.env, MODEM_API_URL: 'https://api.modem.dev/api/v1/' } });
        const stub = recordingExchanges(() => jsonResponse({ error: 'Not Found' }, 404));
        const session = await resolveCliSession(dependenciesFor(io, stub.fetch, createTestClock()));

        await session.fetch('https://api.modem.dev/api/v1/whoami');
        await sendMcpInitialize(session);

        expect(stub.exchanges.map((form) => form.get('resource'))).toEqual(['https://api.modem.dev/api/v1', MCP_URL]);
    });

    it('refuses metadata that names a resource on another origin, before any exchange', async () => {
        const io = createTestCliIo(createSignedInTestState());
        const stub = recordingExchanges(() => jsonResponse({ resource: 'https://elsewhere.example.test/v1' }));
        const session = await resolveCliSession(dependenciesFor(io, stub.fetch, createTestClock()));

        await expect(sendWhoami(session)).rejects.toMatchObject({
            code: 'CLI_SIGN_IN_DISCOVERY_FAILED',
            safeDetails: { stage: 'resource_indicator' },
        });
        expect(stub.exchanges).toHaveLength(0);
    });

    it('records the WorkOS organization the first access token names, and refuses a later token for another', async () => {
        const harness = createCliHarness();
        const stored = storedPerson(harness.io);
        harness.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ person: { ...stored, workos_organization_id: undefined } }));

        await sendWhoami(await sessionOf(harness));
        expect(storedPerson(harness.io)).toMatchObject({ workos_organization_id: 'org_01ACME' });

        harness.fake.tokenAnswersOrganization = 'org_01GLOBEX';
        const failure = await failureOf(async () => sendWhoami(await sessionOf(harness)));

        expect(failure).toMatchObject({ code: 'CLI_ORGANIZATION_CHANGED', exitCode: 2 });
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(false);
    });
});

describe('agent identity refresh', () => {
    it('refreshes a refused assertion, stores the rotated identity before using it, and exchanges again', async () => {
        const harness = createCliHarness();
        const before = storedPerson(harness.io);
        harness.fake.expireAssertions();
        const writes: string[] = [];
        harness.fake.onRequest = (request) => {
            if (request.path === '/oauth2/token') writes.push(storedPerson(harness.io).refresh_token);
        };

        const response = await sendWhoami(await sessionOf(harness));

        expect(response.status).toBe(200);
        const refresh = harness.fake.requestsTo('/agent/identity')[0];
        expect(refresh?.origin).toBe(TEST_AUTHKIT_ENDPOINTS.issuer);
        expect(parseJson(refresh?.body ?? '')).toEqual({ type: 'refresh', refresh_token: before.refresh_token });
        const after = storedPerson(harness.io);
        expect(after.refresh_token).not.toBe(before.refresh_token);
        expect(after.assertion).not.toBe(before.assertion);
        // The second exchange already saw the rotated refresh token on disk.
        expect(writes).toEqual([before.refresh_token, after.refresh_token]);
    });

    it('refreshes ahead of an assertion that says it has expired, without spending a refused exchange', async () => {
        const harness = createCliHarness();
        harness.clock.advance(60 * 60_000);

        await sendWhoami(await sessionOf(harness));

        expect(harness.fake.requests.map((request) => request.path)).toEqual([
            '/.well-known/oauth-protected-resource/v1',
            '/agent/identity',
            '/oauth2/token',
            '/v1/whoami',
        ]);
    });

    it('adopts an identity another process already rotated instead of spending the retired refresh token', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);
        harness.fake.expireAssertions();
        // Another process refreshes first and stores what it got.
        const rotated = harness.fake.issueIdentity('org_01ACME');
        harness.io.files.set(
            TEST_CLI_CREDENTIAL_PATH,
            JSON.stringify({ person: { ...storedPerson(harness.io), assertion: rotated.assertion, refresh_token: rotated.refreshToken } }),
        );

        const response = await sendWhoami(session);

        expect(response.status).toBe(200);
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
        expect(storedPerson(harness.io).refresh_token).toBe(rotated.refreshToken);
    });

    it('signs out when the stored refresh token itself is refused', async () => {
        const harness = createCliHarness();
        harness.fake.revokeAllSessions();

        const failure = await failureOf(async () => sendWhoami(await sessionOf(harness)));

        expect(failure).toMatchObject({ code: 'CLI_AUTH_REQUIRED', exitCode: 2, safeDetails: { reason: 'signed_out' } });
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(false);
    });

    it('keeps the sign-in when AuthKit is temporarily unavailable', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/oauth2/token', () => new Response('down', { status: 503 }));

        const failure = await failureOf(async () => sendWhoami(await sessionOf(harness)));

        expect(failure).toMatchObject({ code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE', retryable: true });
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(true);
        expect((await sendWhoami(await sessionOf(harness))).status).toBe(200);
    });

    it('redacts the assertion, the refresh token and every minted access token', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);

        await sendWhoami(session);

        const stored = storedPerson(harness.io);
        expect(session.secrets).toEqual(expect.arrayContaining([stored.assertion, stored.refresh_token]));
        expect(session.secrets.some((secret) => secret.includes('fake_signature'))).toBe(true);
    });
});

describe('cross-process refresh lock', () => {
    it('takes over a lock whose holder recorded its start long ago, without waiting out the timeout again', async () => {
        const harness = createCliHarness();
        harness.io.files.set(LOCK_PATH, `${JSON.stringify({ pid: 99_999, acquired_at: TEST_CLOCK_START_MS - 60_000 })}\n`);
        const before = storedPerson(harness.io).refresh_token;
        harness.fake.expireAssertions();

        await sendWhoami(await sessionOf(harness));

        expect(harness.clock.sleeps).toEqual([]);
        expect(storedPerson(harness.io).refresh_token).not.toBe(before);
        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
    });

    it('waits for a live holder and then adopts the identity it stored', async () => {
        const harness = createCliHarness();
        harness.io.files.set(LOCK_PATH, `${JSON.stringify({ pid: 99_999, acquired_at: TEST_CLOCK_START_MS })}\n`);
        harness.fake.expireAssertions();
        const winner = harness.fake.issueIdentity('org_01ACME');
        let polls = 0;
        const clock: TestCliClock = {
            ...harness.clock,
            sleep: async (milliseconds) => {
                polls += 1;
                if (polls === 3) {
                    // The other process finishes its refresh: it stores the rotated identity, then releases the lock.
                    harness.io.files.set(
                        TEST_CLI_CREDENTIAL_PATH,
                        JSON.stringify({
                            person: { ...storedPerson(harness.io), assertion: winner.assertion, refresh_token: winner.refreshToken },
                        }),
                    );
                    harness.io.files.delete(LOCK_PATH);
                }
                await harness.clock.sleep(milliseconds);
            },
        };
        const session = await resolveCliSession({ io: harness.io, fetchImplementation: harness.fake.fetch, clock });

        const response = await sendWhoami(session);

        expect(response.status).toBe(200);
        expect(polls).toBe(3);
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
    });
});

/** Parses JSON a command wrote or stored, for assertions that read its fields. */
function parseJson(text: string): any {
    return JSON.parse(text);
}
