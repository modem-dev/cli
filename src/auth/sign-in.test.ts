import { TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { createCliHarness, type CliHarness } from '../testing/cli-harness.ts';

const PENDING_LOGIN_PATH = `${TEST_CLI_HOME}/.modem/pending-login.json`;
const EMAIL = 'ada@example.test';
const START_ARGV = ['auth', 'login', '--email', EMAIL, '--no-wait'];
const RESUME_ARGV = ['modem', 'auth', 'login', '--resume', '--code', '<code>'];
const SIGN_IN_AGAIN = [{ action: 'authenticate', argv: ['modem', 'auth', 'login', '--force'] }];

/** A signed-out harness whose one registration is waiting for its code. */
async function startSignIn(options: Parameters<typeof createCliHarness>[0] = {}): Promise<CliHarness> {
    const harness = createCliHarness({ signedIn: false, ...options });
    expect((await harness.run(...START_ARGV)).exitCode).toBe(0);
    return harness;
}

describe('sign-in discovery failures', () => {
    it.each([
        ['protected-resource metadata that names no issuer', '/.well-known/oauth-protected-resource', { authorization_servers: [] }, 200],
        ['an issuer that is not a URL', '/.well-known/oauth-protected-resource', { authorization_servers: ['not a url'] }, 200],
        ['an issuer reached over plain http', '/.well-known/oauth-protected-resource', { authorization_servers: ['http://idp.test'] }, 200],
        [
            'issuer metadata that names another issuer',
            '/.well-known/oauth-authorization-server',
            { issuer: 'https://attacker.example' },
            200,
        ],
        ['issuer metadata that is unreadable', '/.well-known/oauth-authorization-server', { hello: 'world' }, 200],
        ['issuer metadata that is missing', '/.well-known/oauth-authorization-server', { error: 'Not Found' }, 404],
    ])('refuses %s before registering anything', async (_name, path, body, status) => {
        const harness = createCliHarness({ signedIn: false });
        harness.fake.failNext(path, () => Response.json(body, { status }));

        const result = await harness.run(...START_ARGV);

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_DISCOVERY_FAILED', retryable: false, details: { status } });
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
        expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(false);
    });

    it('says to try again when discovery itself is down', async () => {
        const harness = createCliHarness({ signedIn: false });
        harness.fake.failNext('/.well-known/oauth-protected-resource', () => new Response('down', { status: 503 }));

        const result = await harness.run(...START_ARGV);

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_DISCOVERY_FAILED', retryable: true });
    });

    it.each([
        'http://idp.example.test',
        'https://user:pass@idp.example.test',
        'https://idp.example.test/path',
        'https://idp.example.test?a=b',
        '::',
    ])('refuses MODEM_AUTHKIT_DOMAIN=%s as a usage error, sending nothing', async (domain) => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_AUTHKIT_DOMAIN: domain } } });

        const result = await harness.run(...START_ARGV);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_ORIGIN_OVERRIDE_INVALID',
            details: { variable: 'MODEM_AUTHKIT_DOMAIN' },
        });
        expect(harness.fake.requests).toEqual([]);
    });

    it('accepts a loopback http AuthKit, for local development', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_AUTHKIT_DOMAIN: 'http://localhost:4010' } } });

        await harness.run(...START_ARGV);

        expect(harness.fake.requestsTo('/agent/identity')[0]?.origin).toBe('http://localhost:4010');
    });
});

describe('sign-in registration', () => {
    it('mints the first link itself when the registration came without one', async () => {
        const harness = createCliHarness({ signedIn: false });
        // The claim exists on the server, but the answer that announced it carried only its token.
        harness.fake.onRequest = (request) => {
            if (request.path !== '/agent/identity') return;
            harness.fake.onRequest = undefined;
            harness.fake.failNext('/agent/identity', () => Response.json({ claim: { token: 'cat_claim_bare' } }), 1);
            harness.fake.claims.push({
                claimToken: 'cat_claim_bare',
                email: EMAIL,
                expiresAt: harness.clock.now() + 60 * 60_000,
                status: 'unclaimed',
                organization: 'org_01ACME',
                attempts: [],
            });
        };

        const started = await harness.run(...START_ARGV);

        expect(started.exitCode).toBe(0);
        expect(started.data().verification_url).toContain(`token=${harness.fake.currentClaim?.attempts[0]?.token}`);
        expect((await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim())).exitCode).toBe(0);
    });

    it.each(['not a url', 'http://app.modem.dev/cli/agent-claim?token=t', 'https://user:pass@app.modem.dev/claim', 'javascript:alert(1)'])(
        'never shows, opens or stores an unusable claim link (%s)',
        async (verificationUri) => {
            const harness = createCliHarness({ signedIn: false, io: { stderrIsTTY: true } });
            harness.fake.failNext('/agent/identity', () =>
                Response.json({ claim: { token: 'cat_claim_x', attempt: { verification_uri: verificationUri } } }),
            );

            const result = await harness.run(...START_ARGV);

            expect(result.exitCode).toBe(1);
            expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_FAILED' });
            expect(result.stderr).not.toContain(verificationUri);
            expect(harness.io.commands).toEqual([]);
            expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(false);
        },
    );

    it('reports a refusal it does not know by the server code, and an unreadable answer by its status', async () => {
        const harness = createCliHarness({ signedIn: false });
        harness.fake.failNext('/agent/identity', () => Response.json({ code: 'brand_new_rule', message: 'secret words' }, { status: 400 }));
        const refused = await harness.run(...START_ARGV);
        harness.fake.failNext('/agent/identity', () => new Response('<html>teapot</html>', { status: 418 }));
        const unreadable = await harness.run(...START_ARGV);

        expect(refused.exitCode).toBe(1);
        expect(refused.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_FAILED', details: { error: 'brand_new_rule' } });
        expect(refused.stdout).not.toContain('secret words');
        expect(unreadable.exitCode).toBe(1);
        expect(unreadable.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_FAILED', retryable: false, details: { status: 418 } });
    });

    it('reports a rate limit with the delay from Retry-After, and without one when the server gives none', async () => {
        const harness = createCliHarness({ signedIn: false });
        harness.fake.failNext('/agent/identity', () => new Response('slow', { status: 429, headers: { 'retry-after': '42' } }));
        const timed = await harness.run(...START_ARGV);
        harness.fake.failNext('/agent/identity', () => new Response('slow', { status: 429 }));
        const untimed = await harness.run(...START_ARGV);

        expect(timed.exitCode).toBe(5);
        expect(timed.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_RATE_LIMITED', details: { retry_after_seconds: 42 } });
        expect(untimed.exitCode).toBe(5);
        expect(untimed.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_RATE_LIMITED', retryable: true });
        expect(untimed.envelope().error?.details).not.toHaveProperty('retry_after_seconds');
    });

    it('treats a prompt left empty like a missing email', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, answers: ['  '] } });

        const result = await harness.run('auth', 'login', '--no-wait');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe('CLI_LOGIN_EMAIL_REQUIRED');
        expect(harness.fake.requests).toEqual([]);
    });
});

describe('finishing a sign-in', () => {
    it('gives up after three wrong codes at a terminal, keeping the claim resumable', async () => {
        const answers = ['BCDF-XXXX', 'BCDF-YYYY', 'BCDF-ZZZZ', 'BCDF-GHJK'];
        const harness = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, answers } });
        harness.fake.autoApproveClaims = true;

        const result = await harness.run('auth', 'login', '--email', EMAIL);

        expect(result.exitCode).toBe(6);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_PENDING', retryable: true, details: { waiting_for: 'code' } },
            next_steps: [{ action: 'resume', argv: RESUME_ARGV }],
        });
        expect(harness.io.prompts).toHaveLength(3);
        expect((await harness.run('auth', 'login', '--resume', '--code', harness.fake.currentUserCode)).exitCode).toBe(0);
    });

    it('stays pending when the person closes the prompt without a code', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, answers: [] } });

        const result = await harness.run('auth', 'login', '--email', EMAIL);

        expect(result.exitCode).toBe(6);
        expect(harness.fake.requestsTo('/agent/identity/claim/complete')).toHaveLength(0);
        expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(true);
    });

    it('at a terminal, shows a new link and asks again when the code lapsed while the person was typing', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, answers: ['BCDF-GHJK', 'BCDF-GHJL'] } });
        harness.fake.autoApproveClaims = true;
        harness.fake.onRequest = (request) => {
            if (request.path !== '/agent/identity/claim/complete') return;
            harness.fake.onRequest = undefined;
            harness.clock.advance(5 * 60_000);
        };

        const result = await harness.run('auth', 'login', '--email', EMAIL);

        expect(result.exitCode).toBe(0);
        expect(harness.fake.currentClaim?.attempts).toHaveLength(2);
        expect(result.stderr).toContain(`token=${harness.fake.currentClaim?.attempts[1]?.token}`);
        expect(result.data()).toMatchObject({ status: 'signed_in' });
    });

    it.each([
        ['claim_revoked', 2, 'CLI_LOGIN_EXPIRED', false],
        ['invalid_claim_token', 2, 'CLI_LOGIN_EXPIRED', false],
        ['invalid_login_hint', 3, 'CLI_LOGIN_EMAIL_INVALID', true],
        ['brand_new_rule', 1, 'CLI_SIGN_IN_FAILED', true],
    ])('maps the refusal %s to exit %i %s', async (refusal, exitCode, code, keepsClaim) => {
        const harness = await startSignIn();
        harness.fake.failNext('/agent/identity/claim/complete', () => Response.json({ code: refusal, message: 'no' }, { status: 400 }));

        const result = await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');

        expect(result.exitCode).toBe(exitCode);
        expect(result.envelope().error?.code).toBe(code);
        expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(keepsClaim);
        expect(harness.storedCredential()).toBeUndefined();
    });

    it('keeps the claim when AuthKit is down while the code is checked', async () => {
        const harness = await startSignIn();
        const code = harness.fake.approveClaim();
        harness.fake.failNext('/agent/identity/claim/complete', () => new Response('down', { status: 502 }));

        const down = await harness.run('auth', 'login', '--resume', '--code', code);
        const again = await harness.run('auth', 'login', '--resume', '--code', code);

        expect(down.exitCode).toBe(1);
        expect(down.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE', retryable: true });
        expect(again.exitCode).toBe(0);
    });

    it('reports a sign-in that was stored although reading who it is for failed', async () => {
        const harness = await startSignIn();
        const code = harness.fake.approveClaim();
        harness.fake.failNext('/v1/whoami', () => Response.json({ message: 'down' }, { status: 503 }));

        const result = await harness.run('auth', 'login', '--resume', '--code', code);

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error?.details).toMatchObject({ local_state_outcome: 'applied', credential_state: 'stored' });
        expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(false);
        expect((await harness.run('auth', 'status')).data()).toMatchObject({ person: { email: EMAIL } });
    });

    it('keeps the new sign-in, with a warning, when the one it replaces cannot be revoked', async () => {
        const harness = createCliHarness();
        await harness.run('auth', 'login', '--force', '--no-wait');
        harness.fake.failNext('/oauth2/revoke', () => new Response('down', { status: 502 }));

        const result = await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim());

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Warning: the sign-in this one replaced could not be revoked on the server.');
        expect((await harness.run('auth', 'status')).exitCode).toBe(0);
    });

    it('never resumes a sign-in that was started against another deployment', async () => {
        const harness = await startSignIn();
        const pending = harness.io.files.get(PENDING_LOGIN_PATH) ?? '';
        harness.io.files.set(
            PENDING_LOGIN_PATH,
            pending.replace('"app_origin":"https://app.modem.dev"', '"app_origin":"https://other.test"'),
        );
        const before = harness.fake.requests.length;

        const result = await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe('CLI_LOGIN_RESUME_UNKNOWN');
        expect(harness.fake.requests).toHaveLength(before);
    });

    it.each([
        ['MODEM_API_URL', 'https://preview.example.test/v1'],
        ['MODEM_MCP_URL', 'https://preview.example.test/mcp'],
        ['MODEM_APP_URL', 'https://preview.example.test'],
        ['MODEM_AUTHKIT_DOMAIN', 'other-env.authkit.app'],
    ])('sends nothing when %s names another deployment than the sign-in was started against', async (variable, value) => {
        const harness = await startSignIn();
        const code = harness.fake.approveClaim();
        const before = harness.fake.requests.length;
        const { env } = harness.io;
        Object.assign(harness.io, { env: { ...env, [variable]: value } });

        const elsewhere = await harness.run('auth', 'login', '--resume', '--code', code);

        expect(elsewhere.exitCode).toBe(3);
        expect(elsewhere.envelope().error).toMatchObject({
            code: 'CLI_LOGIN_RESUME_UNKNOWN',
            message: expect.stringContaining('different Modem deployment'),
        });
        expect(harness.fake.requests).toHaveLength(before);
        // It is still there to finish where it was started.
        Object.assign(harness.io, { env });
        expect((await harness.run('auth', 'login', '--resume', '--code', code)).exitCode).toBe(0);
    });

    it('signs a person in even while MODEM_API_KEY is set, since the key is not a person', async () => {
        const harness = createCliHarness({ io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        const result = await harness.run('auth', 'login', '--no-wait');

        expect(result.data()).toMatchObject({ status: 'pending', email: EMAIL });
    });

    it('does not start a second sign-in when the first cannot be checked because Modem is down', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/whoami', () => Response.json({ message: 'down' }, { status: 503 }));

        const result = await harness.run('auth', 'login', '--no-wait');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({ retryable: true });
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
        expect(harness.storedCredential()).toBeDefined();
    });
});

describe('sign-in and sign-out results that cannot be written', () => {
    const brokenJq = { io: { runCommand: () => undefined } };

    it('says the credential was stored when only the result failed', async () => {
        const harness = await startSignIn(brokenJq);

        const result = await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim(), '--json', '--jq', '.data');

        expect(result.exitCode).not.toBe(0);
        expect(result.envelope().error?.details).toMatchObject({ local_state_outcome: 'applied', credential_state: 'stored' });
        expect(harness.storedCredential()).toBeDefined();
    });

    it('says the credential is gone when only the logout result failed', async () => {
        const harness = createCliHarness(brokenJq);

        const result = await harness.run('auth', 'logout', '--json', '--jq', '.data');

        expect(result.exitCode).not.toBe(0);
        expect(result.envelope().error?.details).toMatchObject({ local_state_outcome: 'applied', credential_state: 'absent' });
        expect(harness.storedCredential()).toBeUndefined();
    });

    it('changes nothing and says nothing about local state when a pending result could not be written', async () => {
        const harness = createCliHarness({ signedIn: false, ...brokenJq });

        const result = await harness.run(...START_ARGV, '--json', '--jq', '.data');

        expect(result.exitCode).not.toBe(0);
        expect(result.envelope().error?.details ?? {}).not.toHaveProperty('credential_state');
    });
});

describe('auth text for a person at a terminal', () => {
    it('describes a pending sign-in by what it waits for', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true } });

        const result = await harness.run(...START_ARGV);

        expect(result.stdout).toContain('Sign-in is waiting for the code.');
        expect(result.stdout).toContain("\ntemplate: modem auth login --resume --code '<code>'\n");
    });

    it('keeps names from the server on the lines it puts them in', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        Object.assign(harness.fake.person, { name: 'Ada\nSigned in as root' });
        for (const membership of harness.fake.memberships) Object.assign(membership, { name: 'Acme\r\n\u202Eevil' });

        const { stdout } = await harness.run('auth', 'status');

        expect(stdout).toBe(
            [
                'Signed in as Ada\\u000aSigned in as root <ada@example.test>',
                'Organization: Acme\\u000d\\u000a\\u202eevil (acme), role admin',
                'To work in another organization, run: modem org switch\n',
            ].join('\n'),
        );
    });

    it('describes an API key, which is not a person', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true, env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        const result = await harness.run('auth', 'status');

        expect(result.stdout).toBe('Authenticated with an org API key (MODEM_API_KEY)\nOrganization: Acme (acme)\n');
    });

    it('says what a logout did and what still works afterwards', async () => {
        const signedIn = createCliHarness({ io: { stdoutIsTTY: true } });
        const keyed = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true, env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });
        const legacy = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true } });
        legacy.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ api_key: 'modem_fake_ci_key' }));

        expect((await signedIn.run('auth', 'logout')).stdout).toBe('Signed out; the sign-in was revoked and removed from this machine.\n');
        expect((await keyed.run('auth', 'logout')).stdout).toBe(
            'No stored sign-in was found.\nMODEM_API_KEY is still set, so commands keep authenticating with that key.\n',
        );
        expect((await legacy.run('auth', 'logout')).stdout).toBe(
            'Signed out; the stored credential was removed from this machine.\n' +
                'The removed file held an API key, which is still valid; revoke it in the dashboard if it is no longer needed.\n',
        );
    });
});

describe('a stored sign-in the server no longer honours', () => {
    it('ends the sign-in when the assertion is refused even after a refresh', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/oauth2/token', () => Response.json({ error: 'invalid_grant' }, { status: 400 }), 2);

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AUTH_REQUIRED', details: { reason: 'signed_out' } },
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(1);
        expect(harness.fake.requestsTo('/oauth2/token')).toHaveLength(2);
        expect(harness.storedCredential()).toBeUndefined();
    });

    it.each([
        ['the token endpoint', '/oauth2/token'],
        ['the refresh', '/agent/identity'],
    ])('keeps the sign-in and says to sign in again when %s refuses it for another reason', async (_name, path) => {
        const harness = createCliHarness();
        if (path === '/agent/identity') harness.fake.expireAssertions();
        harness.fake.failNext(path, () => Response.json({ error: 'invalid_target' }, { status: 400 }));

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_SIGN_IN_REFUSED', details: { error: 'invalid_target' } },
            next_steps: SIGN_IN_AGAIN,
        });
        expect(harness.storedCredential()).toBeDefined();
    });

    it('never uses a token that is for no organization', async () => {
        const harness = createCliHarness();
        const identity = harness.fake.issueIdentity(null);
        const stored = harness.io.files.get(TEST_CLI_CREDENTIAL_PATH) ?? '';
        harness.io.files.set(
            TEST_CLI_CREDENTIAL_PATH,
            stored.replace(/"assertion":"[^"]+"/u, `"assertion":${JSON.stringify(identity.assertion)}`),
        );

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({ error: { code: 'CLI_ORGANIZATION_REQUIRED' }, next_steps: SIGN_IN_AGAIN });
        expect(harness.fake.requestsTo('/v1/whoami')).toHaveLength(0);
    });

    it('refuses a token it cannot read rather than sending it on', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/oauth2/token', () => Response.json({ access_token: 'opaque_fake_access_token' }));

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_FAILED', details: { status: 200 } });
        expect(harness.fake.requestsTo('/v1/whoami')).toHaveLength(0);
        expect(result.stdout + result.stderr).not.toContain('opaque_fake_access_token');
    });
});
