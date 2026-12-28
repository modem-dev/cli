import { randomUUID } from 'node:crypto';
import { runModemCli } from '../cli.ts';
import { CliExit } from '../core/cli-errors.ts';
import { CliInterrupted, makeInterruptible } from '../core/interruption.ts';
import { createTestCliIo, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME, TEST_CLI_HOSTNAME, type TestCliIo } from '../core/test-cli-io.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import { createCliHarness, type CliHarness } from '../testing/cli-harness.ts';
import { resolveCliSession, type CliSession } from './cli-session.ts';
import { acquireCredentialLock } from './credential-store.ts';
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

/** A lock another process holds, as that process writes it. */
function lockFile(holder: { readonly acquired_at: number; readonly pid?: number; readonly host?: string }): string {
    return `${JSON.stringify({ id: randomUUID(), pid: 99_999, host: TEST_CLI_HOSTNAME, ...holder })}\n`;
}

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
        harness.io.files.set(LOCK_PATH, lockFile({ acquired_at: TEST_CLOCK_START_MS - 60_000 }));
        const before = storedPerson(harness.io).refresh_token;
        harness.fake.expireAssertions();

        await sendWhoami(await sessionOf(harness));

        expect(harness.clock.sleeps).toEqual([]);
        expect(storedPerson(harness.io).refresh_token).not.toBe(before);
        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
    });

    it('waits for a live holder and then adopts the identity it stored', async () => {
        const harness = createCliHarness();
        harness.io.files.set(LOCK_PATH, lockFile({ acquired_at: TEST_CLOCK_START_MS }));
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

/** Stores `slug`'s sign-in the way another `modem` process finishing `org switch` does, and returns it. */
function switchOrganizationElsewhere(harness: CliHarness, slug: string) {
    const identity = harness.fake.issueIdentity(harness.fake.workosOrganizationIdOf(slug));
    const switched = {
        ...storedPerson(harness.io),
        assertion: identity.assertion,
        refresh_token: identity.refreshToken,
        workos_organization_id: harness.fake.workosOrganizationIdOf(slug),
    };
    harness.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ person: switched }));
    return switched;
}

describe('a sign-in another process replaced meanwhile', () => {
    function createTwoOrganizationHarness(): CliHarness {
        const harness = createCliHarness();
        harness.fake.memberships.push({
            id: 'org_2',
            workosOrganizationId: 'org_01GLOBEX',
            slug: 'globex',
            name: 'Globex',
            role: 'member',
        });
        return harness;
    }

    it('is never written over with what this process learned about the one it started with', async () => {
        const harness = createTwoOrganizationHarness();
        const stored = storedPerson(harness.io);
        harness.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ person: { ...stored, workos_organization_id: undefined } }));
        const session = await sessionOf(harness);
        const switched = switchOrganizationElsewhere(harness, 'globex');

        // The first token names the organization this process's own sign-in is for, which is then stored.
        expect((await sendWhoami(session)).status).toBe(200);

        expect(storedPerson(harness.io)).toEqual(switched);
        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
    });

    it('does not move a running command into another organization', async () => {
        const harness = createTwoOrganizationHarness();
        const session = await sessionOf(harness);
        await sendWhoami(session);
        const switched = switchOrganizationElsewhere(harness, 'globex');
        // The switch revokes the registration it replaced, which ends this process's tokens.
        harness.fake.expireAccessTokens();
        harness.fake.failNext('/oauth2/token', () => jsonResponse({ error: 'invalid_grant' }, 400));

        const failure = await failureOf(() => sendWhoami(session));

        expect(failure).toMatchObject({ code: 'CLI_ORGANIZATION_CHANGED', exitCode: 2, nextStep: { argv: ['modem', 'auth', 'status'] } });
        expect(failure?.retryable).not.toBe(true);
        expect(storedPerson(harness.io)).toEqual(switched);
        // Refused where it was found: nothing was sent in the other organization.
        expect(harness.fake.requestsTo('/v1/whoami')).toHaveLength(2);
        // The sign-in is good; a command started now acts in the organization chosen last.
        expect(parseJson(await (await sendWhoami(await sessionOf(harness))).text()).organization.slug).toBe('globex');
    });

    it('is refused, and left alone, when only its first token shows that it is for another organization', async () => {
        const harness = createTwoOrganizationHarness();
        const session = await sessionOf(harness);
        await sendWhoami(session);
        const { workos_organization_id: _unnamed, ...justSignedIn } = switchOrganizationElsewhere(harness, 'globex');
        harness.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ person: justSignedIn }));
        harness.fake.expireAccessTokens();
        harness.fake.failNext('/oauth2/token', () => jsonResponse({ error: 'invalid_grant' }, 400));

        const failure = await failureOf(() => sendWhoami(session));

        expect(failure).toMatchObject({ code: 'CLI_ORGANIZATION_CHANGED' });
        expect(storedPerson(harness.io)).toEqual(justSignedIn);
    });

    it('is kept when a token for the replaced one names another organization', async () => {
        const harness = createTwoOrganizationHarness();
        const session = await sessionOf(harness);
        const switched = switchOrganizationElsewhere(harness, 'globex');
        harness.fake.tokenAnswersOrganization = 'org_01GLOBEX';

        expect(await failureOf(() => sendWhoami(session))).toMatchObject({ code: 'CLI_ORGANIZATION_CHANGED' });

        expect(storedPerson(harness.io)).toEqual(switched);
    });

    it('is kept when this process’s own registration turns out to be over', async () => {
        const harness = createTwoOrganizationHarness();
        const session = await sessionOf(harness);
        harness.fake.expireAssertions();
        let exchanges = 0;
        harness.fake.onRequest = (request) => {
            // The replacement lands after the refresh and before the last exchange is refused.
            if (request.path === '/oauth2/token' && ++exchanges === 2) switchOrganizationElsewhere(harness, 'globex');
        };
        harness.fake.failNext('/oauth2/token', () => jsonResponse({ error: 'invalid_grant' }, 400), 2);

        const failure = await failureOf(() => sendWhoami(session));

        expect(failure).toMatchObject({ code: 'CLI_AUTH_REQUIRED', safeDetails: { reason: 'signed_out' } });
        expect(storedPerson(harness.io)).toMatchObject({ workos_organization_id: 'org_01GLOBEX' });
    });

    it('is not brought back when it was signed out', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);
        harness.io.files.delete(TEST_CLI_CREDENTIAL_PATH);
        harness.fake.expireAssertions();

        const failure = await failureOf(() => sendWhoami(session));

        expect(failure).toMatchObject({ code: 'CLI_AUTH_REQUIRED', safeDetails: { reason: 'signed_out' } });
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(false);
    });
});

describe('credential lock ownership', () => {
    it('ages a lock with no readable start from when it was first seen, then takes it over', async () => {
        const harness = createCliHarness();
        harness.io.files.set(LOCK_PATH, '');

        const release = await acquireCredentialLock(harness.io, harness.clock);

        const waited = harness.clock.sleeps.reduce((total, sleep) => total + sleep, 0);
        expect(waited).toBe(25_000);
        expect(parseJson(harness.io.files.get(LOCK_PATH) ?? '')).toMatchObject({ pid: process.pid });
        await release();
        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
    });

    it('never deletes the lock of the process that took over from a slow holder', async () => {
        const harness = createCliHarness();
        const release = await acquireCredentialLock(harness.io, harness.clock);
        const successor = lockFile({ acquired_at: harness.clock.now() });
        harness.io.files.set(LOCK_PATH, successor);

        await release();

        expect(harness.io.files.get(LOCK_PATH)).toBe(successor);
    });

    it('is released when the refresh it was taken for fails', async () => {
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        harness.fake.failNext('/agent/identity', () => new Response('down', { status: 503 }));

        await failureOf(async () => sendWhoami(await sessionOf(harness)));

        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
        expect((await sendWhoami(await sessionOf(harness))).status).toBe(200);
    });
});

describe('a refresh that cannot finish', () => {
    /** Runs `act` when the fake receives a refresh, before it answers. */
    function duringRefresh(harness: CliHarness, act: () => void): void {
        harness.fake.onRequest = (request) => {
            if (request.path === '/agent/identity') act();
        };
    }

    /** The refresh tokens the fake was asked to revoke. */
    function revokedTokens(harness: CliHarness): (string | null)[] {
        return harness.fake.requestsTo('/oauth2/revoke').map((request) => new URLSearchParams(request.body).get('token'));
    }

    it('keeps a sign-in another process stored while this one’s refresh token was being refused', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);
        harness.fake.revokeAllSessions();
        const winner = harness.fake.issueIdentity('org_01ACME');
        const stored = { ...storedPerson(harness.io), assertion: winner.assertion, refresh_token: winner.refreshToken };
        duringRefresh(harness, () => harness.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ person: stored })));

        expect((await sendWhoami(session)).status).toBe(200);

        expect(storedPerson(harness.io)).toEqual(stored);
    });

    it('refreshes an identity adopted from another process once that has expired too', async () => {
        const harness = createCliHarness();
        const session = await sessionOf(harness);
        const rotated = harness.fake.issueIdentity('org_01ACME');
        const stored = { ...storedPerson(harness.io), assertion: rotated.assertion, refresh_token: rotated.refreshToken };
        harness.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ person: stored }));
        harness.clock.advance(3 * 60 * 60_000);

        expect((await sendWhoami(session)).status).toBe(200);

        expect(harness.fake.requestsTo('/agent/identity').map((request) => parseJson(request.body).refresh_token)).toEqual([
            rotated.refreshToken,
        ]);
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(true);
    });

    it('does not bring back a sign-in ended meanwhile, and revokes the identity it was given', async () => {
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        duringRefresh(harness, () => harness.io.files.delete(TEST_CLI_CREDENTIAL_PATH));

        const failure = await failureOf(async () => sendWhoami(await sessionOf(harness)));

        expect(failure).toMatchObject({ code: 'CLI_AUTH_REQUIRED', safeDetails: { reason: 'signed_out' } });
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(false);
        expect(revokedTokens(harness)).toHaveLength(1);
        expect(harness.fake.revokedSessions).toEqual(['agent_reg_1']);
    });

    it('spends no refresh token when what it returns could not be stored', async () => {
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        const fullDisk = {
            ...harness.io,
            renameFile: async () => {
                throw new Error('ENOSPC: no space left on device, rename');
            },
        };
        const session = await resolveCliSession({ io: fullDisk, fetchImplementation: harness.fake.fetch, clock: harness.clock });

        const failure = await failureOf(() => sendWhoami(session));

        expect(failure).toMatchObject({ code: 'CLI_CREDENTIAL_WRITE_FAILED' });
        expect(failure?.message).toContain('ENOSPC');
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
        expect((await sendWhoami(await sessionOf(harness))).status).toBe(200);
    });

    it('stores the rotated identity before Ctrl-C ends the command', async () => {
        const harness = createCliHarness();
        const before = storedPerson(harness.io);
        harness.fake.expireAssertions();
        duringRefresh(harness, () => harness.io.interrupt());

        const interruption = new AbortController();
        harness.io.onInterrupt((signal) => interruption.abort(new CliInterrupted(signal)));
        const dependencies = makeInterruptible(
            { io: harness.io, fetchImplementation: harness.fake.fetch, clock: harness.clock },
            interruption.signal,
        );

        const failure = await failureOf(async () => sendWhoami(await resolveCliSession(dependencies)));

        expect(failure).toMatchObject({ code: 'CLI_INTERRUPTED', exitCode: 1 });
        expect(harness.fake.requestsTo('/v1/whoami')).toHaveLength(0);
        expect(storedPerson(harness.io).refresh_token).not.toBe(before.refresh_token);
        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
        harness.fake.onRequest = undefined;
        expect((await sendWhoami(await sessionOf(harness))).status).toBe(200);
    });

    it.each([
        ['the lock cannot be created', 'createExclusiveFile'],
        ['the directory cannot be made', 'mkdir'],
    ])('names the file, and does not call it a network failure, when %s', async (_name, operation) => {
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        Object.assign(harness.io, {
            [operation]: async () => {
                throw new Error('EROFS: read-only file system');
            },
        });

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
            retryable: false,
            message: expect.stringContaining('EROFS'),
            details: { path: LOCK_PATH },
        });
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
    });

    it('gives up on a sign-in server that never answers before its lock can be taken for abandoned', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        harness.fake.failNext('/agent/identity', () => new Promise<Response>(() => undefined));
        const refreshing = new Promise<void>((resolve) => duringRefresh(harness, resolve));

        const failure = failureOf(async () => sendWhoami(await sessionOf(harness)));
        await refreshing;
        await vi.advanceTimersByTimeAsync(24_999);

        expect(await failure).toMatchObject({ code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE', retryable: true });
        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(true);
    });
});

describe('an abandoned credential lock', () => {
    it.each([
        ['its holder has ended', { acquired_at: TEST_CLOCK_START_MS, pid: 4242 }],
        ['it is stamped in the future', { acquired_at: TEST_CLOCK_START_MS + 60 * 60_000 }],
    ])('is taken over at once when %s', async (_name, holder) => {
        const harness = createCliHarness({ io: { endedProcesses: [4242] } });
        harness.io.files.set(LOCK_PATH, lockFile(holder));

        const release = await acquireCredentialLock(harness.io, harness.clock);

        expect(harness.clock.sleeps).toEqual([]);
        await release();
        // Neither the lock nor the file that settles who removes it stays behind.
        expect([...harness.io.files.keys()]).toEqual([TEST_CLI_CREDENTIAL_PATH]);
    });

    it('is not presumed from a process id of another machine', async () => {
        const harness = createCliHarness({ io: { endedProcesses: [4242] } });
        harness.io.files.set(LOCK_PATH, lockFile({ acquired_at: TEST_CLOCK_START_MS, pid: 4242, host: 'other-host' }));

        await (
            await acquireCredentialLock(harness.io, harness.clock)
        )();

        expect(harness.clock.sleeps.reduce((total, sleep) => total + sleep, 0)).toBe(25_000);
    });

    it('is taken over by one of two waiters that both found it, never twice', async () => {
        const harness = createCliHarness();
        harness.io.files.set(LOCK_PATH, lockFile({ acquired_at: TEST_CLOCK_START_MS - 60_000 }));
        // The slow waiter has read the abandoned lock when the quick one takes it over; it carries on after that.
        let resumeSlowWaiter = (): void => undefined;
        const quickWaiterDone = new Promise<void>((resolve) => {
            resumeSlowWaiter = resolve;
        });
        let slowWaiterHasRead = (): void => undefined;
        const slowWaiterRead = new Promise<void>((resolve) => {
            slowWaiterHasRead = resolve;
        });
        let held = false;
        const slowIo: TestCliIo = {
            ...harness.io,
            readFile: async (filePath, options) => {
                const contents = await harness.io.readFile(filePath, options);
                if (filePath === LOCK_PATH && !held) {
                    held = true;
                    slowWaiterHasRead();
                    await quickWaiterDone;
                }
                return contents;
            },
        };

        let slowHasLock = false;
        const slow = acquireCredentialLock(slowIo, harness.clock).then((release) => {
            slowHasLock = true;
            return release;
        });
        await slowWaiterRead;
        const releaseQuick = await acquireCredentialLock(harness.io, harness.clock);
        const quickLock = harness.io.files.get(LOCK_PATH);
        const slowIsWaiting = new Promise<void>((resolve) => {
            const { sleep } = harness.clock;
            Object.assign(harness.clock, {
                sleep: async (milliseconds: number) => {
                    resolve();
                    await sleep(milliseconds);
                },
            });
        });
        resumeSlowWaiter();
        await slowIsWaiting;

        expect(slowHasLock).toBe(false);
        expect(harness.io.files.get(LOCK_PATH)).toBe(quickLock);
        await releaseQuick();
        await (
            await slow
        )();
        expect(harness.io.files.has(LOCK_PATH)).toBe(false);
    });

    it('that cannot be removed ends the wait with the file to delete', async () => {
        const harness = createCliHarness();
        const holder = lockFile({ acquired_at: TEST_CLOCK_START_MS - 60_000 });
        harness.io.files.set(LOCK_PATH, holder);
        // Another process was stopped halfway through taking it over.
        harness.io.files.set(`${LOCK_PATH}.${parseJson(holder).id}`, '');

        const failure = await failureOf(() => acquireCredentialLock(harness.io, harness.clock));

        expect(failure).toMatchObject({ code: 'CLI_CREDENTIAL_LOCKED', exitCode: 1, safeDetails: { path: LOCK_PATH } });
        expect(failure?.retryable).not.toBe(true);
        expect(harness.clock.sleeps.reduce((total, sleep) => total + sleep, 0)).toBeLessThan(30_000);
    });
});

/** Parses JSON a command wrote or stored, for assertions that read its fields. */
function parseJson(text: string): any {
    return JSON.parse(text);
}

describe('requests a session sends', () => {
    it.each(['api_key', 'person'] as const)('never follow a redirect with the %s credential', async (kind) => {
        const harness = createCliHarness({ io: { env: kind === 'api_key' ? { MODEM_API_KEY: 'modem_fake_ci_key' } : {} } });
        const redirects: (RequestRedirect | undefined)[] = [];
        const session = await resolveCliSession({
            io: harness.io,
            clock: harness.clock,
            fetchImplementation: (input, init) => {
                if (new Headers(init?.headers).has('authorization')) redirects.push(init?.redirect);
                return harness.fake.fetch(input, init);
            },
        });

        await session.fetch('https://api.modem.dev/v1/whoami');
        await session.fetch('https://api.modem.dev/v1/whoami', { redirect: 'follow' });

        expect(session.kind).toBe(kind);
        expect(redirects).toEqual(['manual', 'manual']);
    });

    it.each([
        ['an API request', ['auth', 'status']],
        ['an MCP request', ['mcp', 'tools']],
    ])('wait for the credential lock and a slow refresh before %s, past every request deadline', async (_name, argv) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: TEST_CLOCK_START_MS });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const harness = createCliHarness();
        const answerAfter = async (delayMs: number, answer: () => Promise<Response>): Promise<Response> => {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            return answer();
        };
        harness.fake.expireAssertions();
        harness.io.files.set(LOCK_PATH, lockFile({ acquired_at: TEST_CLOCK_START_MS + 900 }));

        const running = runModemCli(argv, {
            io: harness.io,
            clock: { now: () => Date.now(), sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)) },
            fetchImplementation: (input, init) =>
                new Request(input, init).url.endsWith('/agent/identity')
                    ? answerAfter(14_000, () => harness.fake.fetch(input, init))
                    : harness.fake.fetch(input, init),
        });
        await vi.advanceTimersByTimeAsync(24_000);
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(20_000);

        expect(await running).toBe(0);
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(1);
    });
});
