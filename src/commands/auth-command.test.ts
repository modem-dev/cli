import { TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { createCliHarness } from '../testing/cli-harness.ts';

const PENDING_LOGIN_PATH = `${TEST_CLI_HOME}/.modem/pending-login.json`;
const EMAIL = 'ada@example.test';
const CLAIM_LINK = /https:\/\/app\.modem\.dev\/cli\/agent-claim\?token=cat_attempt_\d+/u;
const RESUME_ARGV = ['modem', 'auth', 'login', '--resume', '--code', '<code>'];

/** Parses JSON a request carried. */
function bodyOf(request: { readonly body: string } | undefined): any {
    return JSON.parse(request?.body ?? 'null');
}

describe('modem auth login: discovery and registration', () => {
    it('finds the AuthKit issuer through the API’s protected-resource metadata and registers for the email', async () => {
        const harness = createCliHarness({ signedIn: false });

        const result = await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(result.exitCode).toBe(0);
        expect(harness.fake.requests.map((request) => `${request.method} ${request.origin}${request.path}`)).toEqual([
            'GET https://api.modem.dev/.well-known/oauth-protected-resource/v1',
            'GET https://authkit.modem.test/.well-known/oauth-authorization-server',
            'POST https://authkit.modem.test/agent/identity',
        ]);
        expect(bodyOf(harness.fake.requestsTo('/agent/identity')[0])).toEqual({ type: 'service_auth', login_hint: EMAIL });
        expect(harness.fake.requests.every((request) => request.authorization === null)).toBe(true);
    });

    it('registers with MODEM_AUTHKIT_DOMAIN when it is set, without asking the API', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_AUTHKIT_DOMAIN: 'other-env.authkit.app' } } });

        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(harness.fake.requestsTo('/.well-known/oauth-protected-resource')).toHaveLength(0);
        expect(harness.fake.requestsTo('/agent/identity')[0]?.origin).toBe('https://other-env.authkit.app');
    });

    it('says the deployment offers no CLI sign-in when discovery has no route or the issuer has no agent_auth', async () => {
        const noRoute = createCliHarness({ signedIn: false });
        noRoute.fake.failNext('/.well-known/oauth-protected-resource', () => Response.json({ error: 'Not Found' }, { status: 404 }));
        const noAgentAuth = createCliHarness({ signedIn: false });
        noAgentAuth.fake.agentAuthUnavailable = true;
        const disabled = createCliHarness({ signedIn: false });
        disabled.fake.serviceAuthDisabled = true;

        for (const harness of [noRoute, noAgentAuth, disabled]) {
            const result = await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');
            expect(result.exitCode).toBe(1);
            expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_UNAVAILABLE' });
            expect(result.stderr).not.toMatch(CLAIM_LINK);
        }
    });

    it('refuses an issuer whose endpoints are on another origin', async () => {
        const harness = createCliHarness({ signedIn: false });
        harness.fake.failNext('/.well-known/oauth-authorization-server', () =>
            Response.json({
                issuer: 'https://authkit.modem.test',
                agent_auth: {
                    identity_endpoint: 'https://attacker.example/agent/identity',
                    claim_endpoint: 'https://authkit.modem.test/agent/identity/claim',
                },
            }),
        );

        const result = await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_DISCOVERY_FAILED' });
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
    });

    it('needs an email: asks for it at a terminal, and otherwise names the flag', async () => {
        const pipe = createCliHarness({ signedIn: false });
        const terminal = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, answers: [EMAIL] } });

        const refused = await pipe.run('auth', 'login', '--no-wait');
        await terminal.run('auth', 'login', '--no-wait');

        expect(refused.exitCode).toBe(3);
        expect(refused.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_EMAIL_REQUIRED' },
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login', '--email', '<email>'] }],
        });
        expect(pipe.fake.requests).toEqual([]);
        expect(bodyOf(terminal.fake.requestsTo('/agent/identity')[0])).toMatchObject({ login_hint: EMAIL });
    });

    it('maps invalid_login_hint and rate_limit_exceeded to stable failures', async () => {
        const typo = createCliHarness({ signedIn: false });
        const limited = createCliHarness({ signedIn: false });
        limited.fake.registrationsRemaining = 0;

        const local = await typo.run('auth', 'login', '--email', 'not-an-email', '--no-wait');
        typo.fake.failNext('/agent/identity', () => Response.json({ code: 'invalid_login_hint', message: 'bad' }, { status: 400 }));
        const server = await typo.run('auth', 'login', '--email', EMAIL, '--no-wait');
        const rateLimited = await limited.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(local.envelope().error?.code).toBe('CLI_LOGIN_EMAIL_INVALID');
        expect(server.envelope().error?.code).toBe('CLI_LOGIN_EMAIL_INVALID');
        expect(rateLimited.exitCode).toBe(5);
        expect(rateLimited.envelope().error).toMatchObject({
            code: 'CLI_SIGN_IN_RATE_LIMITED',
            retryable: true,
            details: { retry_after_seconds: 1800 },
        });
    });
});

describe('modem auth login: the claim', () => {
    it('prints the claim page link to stderr, stores the claim token only in the private pending file, and finishes with the code', async () => {
        const harness = createCliHarness({ signedIn: false });

        const started = await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(started.stderr).toMatch(CLAIM_LINK);
        expect(started.data()).toMatchObject({ status: 'pending', email: EMAIL, waiting_for: 'code', resume_argv: RESUME_ARGV });
        expect(started.data().verification_url).toMatch(CLAIM_LINK);
        const claimToken = harness.fake.currentClaim?.claimToken ?? '';
        expect(started.stdout + started.stderr).not.toContain(claimToken);
        expect(harness.io.files.get(PENDING_LOGIN_PATH)).toContain(claimToken);
        expect(harness.storedCredential()).toBeUndefined();

        const finished = await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim());

        expect(finished.exitCode).toBe(0);
        expect(finished.data()).toMatchObject({
            status: 'signed_in',
            already_signed_in: false,
            person: { email: EMAIL },
            organization: { id: 'org_1', slug: 'acme' },
            role: 'admin',
        });
        expect(bodyOf(harness.fake.requestsTo('/agent/identity/claim/complete')[0])).toEqual({
            claim_token: claimToken,
            user_code: 'BCDF-GHJK',
        });
        // The claim token is gone the moment the identity is stored; no access token is ever stored.
        expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(false);
        expect(harness.storedCredential()).toMatchObject({
            person: {
                email: EMAIL,
                authkit: { issuer: 'https://authkit.modem.test' },
                workos_organization_id: 'org_01ACME',
            },
        });
        expect(JSON.stringify(harness.storedCredential())).not.toMatch(/access_token|fake_signature|cat_claim_/u);
        expect((await harness.run('integrations', 'list')).exitCode).toBe(0);
    });

    it('asks a person at the terminal for the code, and again after a typo', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, answers: ['BCDF-XXXX', 'BCDF-GHJK'] } });
        harness.fake.autoApproveClaims = true;

        const result = await harness.run('auth', 'login', '--email', EMAIL);

        expect(result.exitCode).toBe(0);
        expect(harness.io.prompts).toEqual(['Code shown on the page: ', 'Code shown on the page: ']);
        expect(result.stderr).toContain('That code does not match the one on the page; try again.');
    });

    it('reports a wrong --code without spending the claim, so it can be resumed with the right one', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');
        const code = harness.fake.approveClaim();

        const wrong = await harness.run('auth', 'login', '--resume', '--code', 'BCDF-XXXX');
        const right = await harness.run('auth', 'login', '--resume', '--code', code);

        expect(wrong.exitCode).toBe(3);
        expect(wrong.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_CODE_INVALID' },
            next_steps: [{ action: 'resume', argv: RESUME_ARGV }],
        });
        expect(right.exitCode).toBe(0);
    });

    it('waits and retries while the page has not recorded the approval, then reports it pending', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');
        let completes = 0;
        harness.fake.onRequest = (request) => {
            if (request.path === '/agent/identity/claim/complete' && ++completes === 3) harness.fake.approveClaim();
        };

        const approved = await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');

        expect(approved.exitCode).toBe(0);
        expect(harness.clock.sleeps).toEqual([3000, 3000]);

        const never = createCliHarness({ signedIn: false });
        await never.run('auth', 'login', '--email', EMAIL, '--no-wait');
        const pending = await never.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');
        const once = await never.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK', '--no-wait');

        expect(pending.exitCode).toBe(6);
        expect(pending.envelope()).toMatchObject({
            error: {
                code: 'CLI_LOGIN_PENDING',
                retryable: true,
                details: {
                    waiting_for: 'approval',
                    email: EMAIL,
                    verification_url: expect.stringContaining('/cli/agent-claim?token='),
                    expires_at: expect.any(String),
                    resume_argv: RESUME_ARGV,
                },
            },
            next_steps: [{ action: 'resume', argv: RESUME_ARGV }],
        });
        expect(once.exitCode).toBe(6);
        expect(never.fake.requestsTo('/agent/identity/claim/complete')).toHaveLength(12);
    });

    it('mints a new link with the stored claim token when the code lapsed, and prints it', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');
        const firstLink = harness.fake.currentClaim?.attempts[0]?.token;
        harness.fake.approveClaim();
        harness.clock.advance(5 * 60_000);

        const lapsed = await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');

        expect(lapsed.exitCode).toBe(6);
        expect(lapsed.envelope().error).toMatchObject({ code: 'CLI_LOGIN_PENDING', details: { waiting_for: 'code' } });
        const secondLink = harness.fake.currentClaim?.attempts[1]?.token ?? '';
        expect(secondLink).not.toBe(firstLink);
        expect(lapsed.stderr).toContain(`token=${secondLink}`);
        expect(lapsed.envelope().error?.details?.verification_url).toContain(`token=${secondLink}`);
        expect(bodyOf(harness.fake.requests.find((request) => request.path === '/agent/identity/claim'))).toEqual({
            type: 'service_auth',
            claim_token: harness.fake.currentClaim?.claimToken,
            login_hint: EMAIL,
        });

        const finished = await harness.run('auth', 'login', '--resume', '--code', harness.fake.currentUserCode);
        expect(finished.exitCode).toBe(0);
    });

    it('prints a new link on --resume without a code once the last one has lapsed', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');
        harness.clock.advance(5 * 60_000);

        const renewed = await harness.run('auth', 'login', '--resume');
        const fresh = await harness.run('auth', 'login', '--resume');

        expect(renewed.exitCode).toBe(0);
        expect(renewed.data()).toMatchObject({ status: 'pending', waiting_for: 'code' });
        expect(harness.fake.currentClaim?.attempts).toHaveLength(2);
        expect(fresh.exitCode).toBe(3);
        expect(fresh.envelope().error?.code).toBe('CLI_LOGIN_CODE_REQUIRED');
    });

    it('keeps the claim when too many links were made, and deletes it when the claim is over', async () => {
        const crowded = createCliHarness({ signedIn: false });
        crowded.fake.maxAttemptsPerClaim = 1;
        await crowded.run('auth', 'login', '--email', EMAIL, '--no-wait');
        crowded.clock.advance(5 * 60_000);
        const tooMany = await crowded.run('auth', 'login', '--resume');

        expect(tooMany.exitCode).toBe(5);
        expect(tooMany.envelope().error).toMatchObject({ code: 'CLI_LOGIN_TOO_MANY_ATTEMPTS', retryable: true });
        expect(crowded.io.files.has(PENDING_LOGIN_PATH)).toBe(true);

        for (const [end, code] of [
            [(harness: ReturnType<typeof createCliHarness>) => harness.fake.denyClaim(), 'CLI_LOGIN_DENIED'],
            [(harness: ReturnType<typeof createCliHarness>) => harness.clock.advance(25 * 60 * 60_000), 'CLI_LOGIN_EXPIRED'],
            [
                (harness: ReturnType<typeof createCliHarness>) => {
                    const claim = harness.fake.currentClaim;
                    if (claim !== undefined) claim.status = 'claimed';
                },
                'CLI_LOGIN_ALREADY_CLAIMED',
            ],
        ] as const) {
            const harness = createCliHarness({ signedIn: false });
            await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');
            end(harness);

            const result = await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');

            expect(result.exitCode).toBe(2);
            expect(result.envelope()).toMatchObject({
                error: { code },
                next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
            });
            expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(false);
        }
    });

    it('asks for an organization to be picked again when the claim was approved without one', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');
        const code = harness.fake.approveClaim(null);

        const result = await harness.run('auth', 'login', '--resume', '--code', code);

        expect(result.exitCode).toBe(6);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_LOGIN_PENDING', details: { waiting_for: 'organization_selection' } });
        expect(result.stderr).toContain('Open this link again and pick the organization the CLI should act in:');
        expect(harness.storedCredential()).toBeUndefined();
        expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(true);
    });

    it('opens the claim page only for a person at a terminal, and not with --no-open', async () => {
        const terminal = createCliHarness({ signedIn: false, io: { stderrIsTTY: true, platform: 'linux' } });
        const noOpen = createCliHarness({ signedIn: false, io: { stderrIsTTY: true, platform: 'linux' } });
        const agent = createCliHarness({ signedIn: false });

        await terminal.run('auth', 'login', '--email', EMAIL, '--no-wait');
        await noOpen.run('auth', 'login', '--email', EMAIL, '--no-wait', '--no-open');
        await agent.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(terminal.io.commands.map((call) => call.command)).toEqual(['xdg-open']);
        expect(terminal.io.commands[0]?.args[0]).toMatch(CLAIM_LINK);
        expect(noOpen.io.commands).toEqual([]);
        expect(agent.io.commands).toEqual([]);
    });

    it('shows the link before it tries to open a browser, which may hang', async () => {
        const shownWhenOpened: string[] = [];
        const harness = createCliHarness({
            signedIn: false,
            io: {
                stderrIsTTY: true,
                runCommand: () => {
                    shownWhenOpened.push(harness.io.stderr.join(''));
                    return { code: 0, stdout: '', stderr: '' };
                },
            },
        });

        const result = await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(result.data()).toMatchObject({ browser_opened: true });
        expect(shownWhenOpened).toEqual([expect.stringMatching(CLAIM_LINK)]);
    });

    it('finishes the pending sign-in with --code alone, instead of replacing the claim the code is for', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        const result = await harness.run('auth', 'login', '--code', harness.fake.approveClaim());

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ status: 'signed_in', already_signed_in: false });
        expect(harness.fake.claims).toHaveLength(1);
    });

    it('refuses --code when no sign-in is waiting for one, registering nothing', async () => {
        const harness = createCliHarness({ signedIn: false });

        const result = await harness.run('auth', 'login', '--email', EMAIL, '--code', 'BCDF-GHJK');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_LOGIN_RESUME_UNKNOWN',
            message: expect.stringContaining('No Modem sign-in is in progress'),
        });
        expect(harness.fake.requests).toEqual([]);
    });

    it('registers nothing when the claim could not be stored', async () => {
        const harness = createCliHarness({ signedIn: false });
        Object.assign(harness.io, {
            writeFile: async () => {
                throw new Error('EACCES: permission denied');
            },
        });

        const result = await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_CREDENTIAL_WRITE_FAILED', retryable: false });
        expect(harness.fake.requests).toEqual([]);
    });

    it('without a terminal or --code, exits 6 with the resume command instead of waiting', async () => {
        const harness = createCliHarness({ signedIn: false });

        const result = await harness.run('auth', 'login', '--email', EMAIL);

        expect(result.exitCode).toBe(6);
        expect(result.stderr).toMatch(CLAIM_LINK);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_PENDING', details: { waiting_for: 'code' } },
            next_steps: [{ action: 'resume', argv: RESUME_ARGV }],
        });
    });

    it('refuses --resume when no sign-in is in progress', async () => {
        const result = await createCliHarness({ signedIn: false }).run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe('CLI_LOGIN_RESUME_UNKNOWN');
    });

    it('reports an existing usable sign-in instead of starting another, unless --force, which revokes the one it replaces', async () => {
        const harness = createCliHarness();

        const existing = await harness.run('auth', 'login');
        expect(existing.data()).toMatchObject({ status: 'signed_in', already_signed_in: true });
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);

        await harness.run('auth', 'login', '--force', '--no-wait');
        expect(harness.fake.currentClaim?.email).toBe(EMAIL);
        const replaced = await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim());

        expect(replaced.data()).toMatchObject({ status: 'signed_in', already_signed_in: false });
        expect(harness.fake.revokedSessions).toEqual(['agent_reg_1']);
    });

    it('renders text for a person at a terminal', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true, stdinIsTTY: true, answers: ['BCDF-GHJK'] } });
        harness.fake.autoApproveClaims = true;

        const result = await harness.run('auth', 'login', '--email', EMAIL, '--no-open');

        expect(result.stdout).toBe(
            'Signed in as Ada Example <ada@example.test>\n' +
                'Organization: Acme (acme), role admin\n' +
                'To work in another organization, run: modem org switch\n',
        );
    });
});

describe('modem auth status', () => {
    it('reports the person, credential source, organization and role', async () => {
        const result = await createCliHarness().run('auth', 'status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({
            credential: { kind: 'person', source: 'file' },
            person: { id: 'user_1', email: 'ada@example.test', name: 'Ada Example' },
            organization: { id: 'org_1', slug: 'acme', name: 'Acme' },
            role: 'admin',
        });
    });

    it('exits 2 with the login command when signed out', async () => {
        const result = await createCliHarness({ signedIn: false }).run('auth', 'status');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AUTH_REQUIRED' },
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });
    });

    it('reports an environment API key as the key’s own organization', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        const result = await harness.run('auth', 'status');

        expect(result.data()).toEqual({
            credential: { kind: 'api_key', source: 'environment' },
            person: null,
            organization: { id: 'org_1', slug: 'acme', name: 'Acme' },
            role: null,
        });
        expect(harness.fake.requestsTo('/v1/whoami')[0]).toMatchObject({ authorization: 'Bearer modem_fake_ci_key' });
    });

    it('signs the person out locally when the refresh token is no longer valid', async () => {
        const harness = createCliHarness();
        harness.fake.revokeAllSessions();

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(2);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_AUTH_REQUIRED', details: { reason: 'signed_out' } });
        expect(harness.storedCredential()).toBeUndefined();
    });

    it('refuses with the sign-in command once the person has left the organization the sign-in is for', async () => {
        const harness = createCliHarness();
        harness.fake.memberships = [{ id: 'org_2', workosOrganizationId: 'org_01GLOBEX', slug: 'globex', name: 'Globex', role: 'member' }];

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(2);
        // One fresh access token was tried before giving up.
        expect(harness.fake.requestsTo('/oauth2/token')).toHaveLength(2);
    });
});

describe('modem auth logout', () => {
    it('revokes the registration at the issuer with the refresh token, then deletes the stored sign-in', async () => {
        const harness = createCliHarness();
        const refreshToken = JSON.stringify(harness.storedCredential()).match(/rt_\d+_fake_refresh_token/u)?.[0];

        const result = await harness.run('auth', 'logout');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({ removed: true, revoked: true });
        const [revoke] = harness.fake.requestsTo('/oauth2/revoke');
        expect(revoke?.origin).toBe('https://authkit.modem.test');
        expect(Object.fromEntries(new URLSearchParams(revoke?.body))).toEqual({ token_type_hint: 'refresh_token', token: refreshToken });
        expect(harness.fake.revokedSessions).toEqual(['agent_reg_1']);
        expect(harness.storedCredential()).toBeUndefined();
    });

    it('keeps the sign-in, and fails retryably, when the issuer answers 5xx', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/oauth2/revoke', () => new Response('upstream down', { status: 502 }));

        const result = await harness.run('auth', 'logout');

        expect(result.exitCode).toBe(1);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_SIGN_OUT_FAILED', retryable: true },
            next_steps: [{ action: 'sign_out', argv: ['modem', 'auth', 'logout'] }],
        });
        expect(harness.storedCredential()).toBeDefined();
        expect((await harness.run('auth', 'logout')).data()).toEqual({ removed: true, revoked: true });
    });

    it('deletes the sign-in without revoking it with --local, and says it stays valid on the server', async () => {
        const harness = createCliHarness();
        const terminal = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.failNext('/oauth2/revoke', () => new Response('upstream down', { status: 502 }));

        const refused = await harness.run('auth', 'logout');
        const local = await harness.run('auth', 'logout', '--local');

        expect(refused.envelope().error?.message).toContain('modem auth logout --local');
        expect(local.exitCode).toBe(0);
        expect(local.data()).toEqual({ removed: true, revoked: false });
        expect(harness.fake.requestsTo('/oauth2/revoke')).toHaveLength(1);
        expect(harness.storedCredential()).toBeUndefined();
        expect((await terminal.run('auth', 'logout', '--local')).stdout).toBe(
            'Signed out; the stored credential was removed from this machine.\nIt was not revoked, so it stays valid on the server until it expires.\n',
        );
    });

    it('waits for another command’s refresh, then revokes the identity that refresh stored', async () => {
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        const spent = JSON.stringify(harness.storedCredential()).match(/rt_\d+_fake_refresh_token/u)?.[0];
        let logout: ReturnType<typeof harness.run> | undefined;
        harness.fake.onRequest = (request) => {
            if (request.path !== '/agent/identity') return;
            harness.fake.onRequest = undefined;
            logout = harness.run('auth', 'logout');
        };

        await harness.run('auth', 'status');
        await logout;

        expect(harness.storedCredential()).toBeUndefined();
        expect(new URLSearchParams(harness.fake.requestsTo('/oauth2/revoke')[0]?.body).get('token')).not.toBe(spent);
        expect(harness.fake.revokedSessions).toEqual(['agent_reg_1']);
    });

    it('reports a sign-in it could not delete as a local failure', async () => {
        const harness = createCliHarness();
        const { removeFile } = harness.io;
        Object.assign(harness.io, {
            removeFile: async (filePath: string) => {
                if (filePath === TEST_CLI_CREDENTIAL_PATH) throw new Error('EPERM: operation not permitted');
                await removeFile(filePath);
            },
        });

        const result = await harness.run('auth', 'logout');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
            retryable: false,
            details: { path: TEST_CLI_CREDENTIAL_PATH },
        });
    });

    it('revokes at the issuer that made the sign-in, whatever MODEM_AUTHKIT_DOMAIN names now', async () => {
        const harness = createCliHarness({ io: { env: { MODEM_AUTHKIT_DOMAIN: 'other-env.authkit.app' } } });

        await harness.run('auth', 'logout');

        expect(harness.fake.requestsTo('/oauth2/revoke')[0]?.origin).toBe('https://authkit.modem.test');
    });

    it('is a no-op when nothing is stored, and notes an API key that keeps working', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        const result = await harness.run('auth', 'logout');

        expect(result.data()).toEqual({ removed: false, environment_api_key_active: true });
        expect(harness.fake.requests).toEqual([]);
    });

    it('also discards a sign-in that was still waiting for its code', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        await harness.run('auth', 'logout');

        expect(harness.io.files.has(PENDING_LOGIN_PATH)).toBe(false);
    });
});

describe('an API key file left by CLI 0.2.x (no longer used)', () => {
    function createLegacyHarness(io: Parameters<typeof createCliHarness>[0] = {}) {
        const harness = createCliHarness({ signedIn: false, ...io });
        harness.io.files.set(TEST_CLI_CREDENTIAL_PATH, JSON.stringify({ api_key: harness.fake.apiKey }));
        return harness;
    }

    it('is refused, with the sign-in that replaces it, and the key is never sent', async () => {
        const harness = createLegacyHarness();

        const result = await harness.run('integrations', 'list');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({
            ok: false,
            error: { code: 'CLI_AUTH_REQUIRED', details: { reason: 'legacy_api_key' } },
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });
        expect(harness.fake.requests).toEqual([]);
    });

    it('is replaced by auth login, which stores a person sign-in and nothing of the key', async () => {
        const harness = createLegacyHarness();
        await harness.run('auth', 'login', '--email', EMAIL, '--no-wait');

        const result = await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim());

        expect(result.data()).toMatchObject({ status: 'signed_in', already_signed_in: false });
        expect(harness.io.files.get(TEST_CLI_CREDENTIAL_PATH)).not.toContain(harness.fake.apiKey);
        expect((await harness.run('integrations', 'list')).exitCode).toBe(0);
    });

    it('is removed by auth logout, which says the key itself is still valid and revokes nothing', async () => {
        const harness = createLegacyHarness();

        const result = await harness.run('auth', 'logout');

        expect(result.data()).toEqual({ removed: true, api_key_still_valid: true });
        expect(harness.io.files.has(TEST_CLI_CREDENTIAL_PATH)).toBe(false);
        expect(harness.fake.requests).toEqual([]);
    });

    it('never writes the key anywhere else: not to stdout, stderr, or another file', async () => {
        const harness = createLegacyHarness();

        const results = [
            await harness.run('auth', 'status'),
            await harness.run('status'),
            await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user'),
            await harness.run('mcp', 'tools'),
        ];

        for (const result of results) expect(result.stdout + result.stderr).not.toContain(harness.fake.apiKey);
        const holders = [...harness.io.files.entries()].filter(([, contents]) => contents.includes(harness.fake.apiKey));
        expect(holders.map(([path]) => path)).toEqual([TEST_CLI_CREDENTIAL_PATH]);
    });
});
