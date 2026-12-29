import { chmod, lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FAKE_AUTOMATION_TOOLS } from '../testing/fake-modem.ts';
import { createCliWorld, type CliProcessResult, type CliWorld } from './cli-process.ts';

const SECRET_PATTERN = /fake_signature|fake_assertion|fake_refresh_token|cat_claim_/u;
const EMAIL = 'ada@example.test';

let world: CliWorld;
beforeEach(async () => {
    world = await createCliWorld();
});
afterEach(async () => {
    await world.close();
});

/** Signs the world's person in through the two-step flow, as the first step of tests that are about something else. */
async function signIn(): Promise<void> {
    await world.run(['auth', 'login', '--email', EMAIL, '--no-wait', '--json']);
    const resumed = await world.run(['auth', 'login', '--resume', '--code', world.server.fake.approveClaim(), '--json']);
    expect(resumed.exitCode).toBe(0);
}

describe('onboarding as a coding agent with no terminal', () => {
    it('goes from a fresh machine to a working setup using only the guide, JSON results and exit codes', async () => {
        const { fake } = world.server;
        const transcript: CliProcessResult[] = [];
        const run = async (...argv: string[]): Promise<CliProcessResult> => {
            const result = await world.run(argv);
            transcript.push(result);
            return result;
        };

        // The guide: prose on stdout, nothing touched.
        const guide = await run('init');
        expect(guide.exitCode).toBe(0);
        expect(guide.stdout).toContain('# Set up Modem from a coding agent');
        expect(fake.requests).toHaveLength(0);

        // 1. Where setup stands.
        const before = await run('status', '--json');
        expect(before.exitCode).toBe(0);
        expect(before.data()).toMatchObject({
            ready: false,
            auth: { state: 'signed_out' },
            next_steps: [{ step: 'sign_in' }, { step: 'install_skill' }],
        });

        // An organization-scoped command before sign-in: exit 2 and the command that fixes it.
        const tooEarly = await run('integrations', 'list');
        expect(tooEarly.exitCode).toBe(2);
        expect(tooEarly.envelope().next_steps).toEqual([{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }]);

        // 2. Sign in: register for the email, the person approves on the claim page and reads back the code.
        const started = await run('auth', 'login', '--email', EMAIL, '--no-wait', '--json');
        expect(started.exitCode).toBe(0);
        expect(started.data()).toMatchObject({
            status: 'pending',
            email: EMAIL,
            waiting_for: 'code',
            resume_argv: ['modem', 'auth', 'login', '--resume', '--code', '<code>'],
        });
        expect(started.data().verification_url).toMatch(
            new RegExp(`^${world.server.origin}/cli/agent-claim\\?token=cat_attempt_\\d+$`, 'u'),
        );
        expect(started.stderr).toContain(String(started.data().verification_url));
        // The claim token is a secret: only the 0600 pending file holds it.
        const pendingPath = path.join(world.home, '.modem', 'pending-login.json');
        expect((await stat(pendingPath)).mode & 0o777).toBe(0o600);

        // A code typed before the person approved: not confirmed yet, checked once with --no-wait.
        const notYet = await run('auth', 'login', '--resume', '--code', 'BCDF-GHJK', '--no-wait', '--json');
        expect(notYet.exitCode).toBe(6);
        expect(notYet.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_PENDING', details: { waiting_for: 'approval' } },
            next_steps: [{ argv: ['modem', 'auth', 'login', '--resume', '--code', '<code>'] }],
        });

        const signedIn = await run('auth', 'login', '--resume', '--code', fake.approveClaim(), '--json');
        expect(signedIn.exitCode).toBe(0);
        expect(signedIn.data()).toMatchObject({ status: 'signed_in', organization: { slug: 'acme' }, role: 'admin' });

        // The stored sign-in is private to the person, holds no access token, and the claim token is gone.
        const credentialPath = path.join(world.home, '.modem', 'credentials.json');
        expect((await stat(credentialPath)).mode & 0o777).toBe(0o600);
        expect(await readFile(credentialPath, 'utf8')).not.toMatch(/access_token|fake_signature|cat_claim_/u);
        await expect(stat(pendingPath)).rejects.toMatchObject({ code: 'ENOENT' });

        // 3. Organization: the one chosen in the browser.
        expect((await run('auth', 'status', '--json')).data()).toMatchObject({ organization: { slug: 'acme' } });

        // 4. Integrations: list, hand over the link, wait until the list says connected.
        const listed = await run('integrations', 'list', '--json');
        expect(listed.envelope().data).toEqual(
            expect.arrayContaining([expect.objectContaining({ slug: 'slack', state: 'not-connected' })]),
        );
        const link = await run('integrations', 'connect', 'slack', '--no-wait', '--json');
        expect(link.data()).toMatchObject({ status: 'pending', connect_url: `${world.server.origin}/connect/slack` });
        const stillPending = await run('integrations', 'connect', 'slack', '--no-open', '--timeout', '2', '--interval', '1', '--json');
        expect(stillPending.exitCode).toBe(6);
        expect(stillPending.envelope().error?.code).toBe('CLI_INTEGRATION_CONNECT_PENDING');
        fake.connectAfterListReads = { slug: 'slack', reads: 0 };
        const connected = await run('integrations', 'connect', 'slack', '--no-open', '--timeout', '30', '--interval', '1', '--json');
        expect(connected.exitCode).toBe(0);
        expect(connected.data()).toMatchObject({ status: 'connected' });

        // 5. Skill and MCP registration, in the project and for the person.
        expect((await run('skill', 'install', '--scope', 'project', '--host', 'claude')).exitCode).toBe(0);
        const skillCopy = path.join(world.project, '.claude', 'skills', 'modem-cli');
        expect((await lstat(skillCopy)).isDirectory()).toBe(true);
        expect(await readFile(path.join(skillCopy, 'SKILL.md'), 'utf8')).toContain('modem');
        expect((await run('mcp', 'install', '--host', 'claude', '--scope', 'project', '--json')).data()).toMatchObject({
            state: 'installed',
            changed: true,
        });
        expect(JSON.parse(await readFile(path.join(world.project, '.mcp.json'), 'utf8'))).toEqual({
            mcpServers: { modem: { type: 'http', url: `${world.server.origin}/mcp` } },
        });

        // 6. A first automation from a template, created through the MCP tool as the person.
        fake.tools = [...fake.tools, ...FAKE_AUTOMATION_TOOLS];
        const templates = await run('automation-templates', 'list-templates', '--json');
        expect(templates.envelope().data).toEqual([
            expect.objectContaining({ slug: 'weekly-customer-digest', requiredIntegrations: ['slack'] }),
        ]);
        const template = (await run('automation-templates', 'get-template', 'weekly-customer-digest', '--json')).data();
        expect(template).toMatchObject({ prompt: expect.any(String), schedule: { type: 'cron' }, modelLevel: 'med' });
        expect((await run('mcp', 'tools', '--json')).data().tools).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: 'create_automation', effect: 'destructive' }),
                expect.objectContaining({ name: 'list_automations', effect: 'read' }),
            ]),
        );
        expect((await run('mcp', 'call', 'list_automations', '--json')).data()).toMatchObject({ structured_content: { automations: [] } });
        const automationInput = path.join(world.project, 'automation.json');
        await writeFile(
            automationInput,
            JSON.stringify({
                name: template.name,
                timezone: 'America/New_York',
                schedule: template.schedule,
                prompt: template.prompt,
                modelLevel: template.modelLevel,
                outputChannels: template.outputChannels,
                sourceDefaultTaskSlug: template.slug,
            }),
        );
        expect((await run('mcp', 'describe', 'create_automation', '--json')).exitCode).toBe(0);
        const checked = await run('mcp', 'call', 'create_automation', '--input', `@${automationInput}`, '--dry-run', '--json');
        expect(checked.data()).toMatchObject({ dry_run: true, sent: false, validation: { valid: true } });
        expect(fake.automations).toEqual([]);
        const created = await run('mcp', 'call', 'create_automation', '--input', `@${automationInput}`, '--yes', '--json');
        expect(created.exitCode).toBe(0);
        expect((await run('mcp', 'call', 'list_automations', '--json')).data()).toMatchObject({
            structured_content: { automations: [{ name: 'Weekly customer digest', sourceDefaultTaskSlug: 'weekly-customer-digest' }] },
        });
        // A second create from the same template is refused, as Modem refuses a second copy.
        const again = await run('mcp', 'call', 'create_automation', '--input', `@${automationInput}`, '--yes', '--json');
        expect(again.envelope().error?.code).toBe('CLI_MCP_TOOL_ERROR');
        expect(fake.automations).toHaveLength(1);

        // 7. Confirm and use it.
        const after = await run('status', '--json');
        expect(after.data()).toMatchObject({
            ready: true,
            auth: { state: 'signed_in', person: { email: 'ada@example.test' } },
            integrations: { state: 'connected', connected: ['slack'] },
            mcp: { state: 'reachable', hosts: [{ host: 'claude', scope: 'project' }] },
            skill: [{ host: 'claude', scope: 'project', state: 'copied' }],
        });
        expect((await run('mcp', 'tools', '--json')).data().tools).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: 'modem_agent_invoke' })]),
        );
        expect((await run('mcp', 'call', 'modem_docs', '--input', '{"query":"sso"}')).data()).toMatchObject({
            structured_content: { pages: expect.any(Array) },
        });
        const answer = await run('ask', 'What are customers asking about this week?', '--json');
        expect(answer.exitCode).toBe(0);
        expect(answer.data()).toMatchObject({ status: 'completed', text: 'Three customers asked about SSO this week.' });

        // The OpenAPI-derived commands and the raw passthrough work with the same sign-in.
        expect((await run('topics', 'list')).envelope()).toMatchObject({ ok: true, data: [{ title: 'SSO login loop' }] });
        expect((await run('api', 'GET', '/whoami')).exitCode).toBe(0);

        // Reversible.
        expect((await run('mcp', 'uninstall', '--host', 'claude', '--scope', 'project', '--json')).data()).toMatchObject({
            state: 'absent',
            changed: true,
        });
        // The file `install` created holds nothing else, so it goes too.
        await expect(stat(path.join(world.project, '.mcp.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await run('skill', 'uninstall', '--scope', 'project', '--host', 'claude')).exitCode).toBe(0);
        await expect(lstat(skillCopy)).rejects.toMatchObject({ code: 'ENOENT' });
        const loggedOut = await run('auth', 'logout', '--json');
        expect(loggedOut.data()).toEqual({ removed: true, revoked: true });
        expect((await run('status', '--json')).data()).toMatchObject({ ready: false, auth: { state: 'signed_out' } });

        // Nothing secret reached any stream; access tokens came from AuthKit's token endpoint, and logout revoked there.
        expect(transcript.map((result) => result.stdout + result.stderr).join('\n')).not.toMatch(SECRET_PATTERN);
        expect(fake.requestsTo('/oauth2/token').length).toBeGreaterThan(0);
        expect(fake.revokedSessions).toHaveLength(1);
    });

    it('prints the link and exits 6 with the resume command when an agent runs the plain sign-in without a terminal', async () => {
        const result = await world.run(['auth', 'login', '--email', EMAIL, '--json']);

        expect(result.exitCode).toBe(6);
        expect(result.stderr).toContain(`${world.server.origin}/cli/agent-claim?token=cat_attempt_`);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_PENDING', details: { waiting_for: 'code' } },
            next_steps: [{ action: 'resume', argv: ['modem', 'auth', 'login', '--resume', '--code', '<code>'] }],
        });
        const finished = await world.run(['auth', 'login', '--resume', '--code', world.server.fake.approveClaim(), '--json']);
        expect(finished.data()).toMatchObject({ status: 'signed_in', person: { email: EMAIL } });
        expect(result.stdout + result.stderr + finished.stdout + finished.stderr).not.toMatch(SECRET_PATTERN);
    });

    it('authenticates CI with MODEM_API_KEY and stores nothing', async () => {
        const result = await world.run(['integrations', 'list'], { env: { MODEM_API_KEY: world.server.fake.apiKey } });

        expect(result.exitCode).toBe(0);
        expect(world.server.fake.requestsTo('/v1/integrations')[0]).toMatchObject({ authorization: `Bearer ${world.server.fake.apiKey}` });
        await expect(stat(path.join(world.home, '.modem', 'credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(result.stdout + result.stderr).not.toContain(world.server.fake.apiKey);
    });
});

describe('onboarding as a person', () => {
    it('the interactive setup signs in, connects an integration, installs the skill and registers MCP, then summarizes', async () => {
        const { fake } = world.server;
        fake.autoApproveClaims = true;
        // Reads: the wizard's list, the connect lookup, then the first poll finds it connected.
        fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        // Answers, one per line: the email; the code the page shows; connect slack; skill for claude; MCP for cursor.
        const result = await world.run(['init', '--interactive', '--format', 'text'], {
            stdin: `${EMAIL}\nBCDF-GHJK\nslack\nclaude\ncursor\n`,
        });

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Open this link to sign in to Modem or create an account, then pick an organization and approve:');
        expect(result.stderr).toContain('Signed in as ada@example.test, working in Acme (acme).');
        expect(result.stderr).toContain(`${world.server.origin}/connect/slack`);
        expect(result.stderr).toContain('Slack is connected.');
        expect(result.stdout).toContain('Modem is set up.');
        expect(result.stdout).toContain('✓ Sign-in              signed in as ada@example.test');
        expect(result.stdout).toContain('✓ Integrations         slack');
        expect(result.stdout).toContain('✓ Skill installed for  claude (user)');
        expect(result.stdout).toContain('✓ MCP registered in    cursor (user)');
        expect(result.stdout).toContain('Try: modem ask');
        expect(JSON.parse(await readFile(path.join(world.home, '.cursor', 'mcp.json'), 'utf8'))).toEqual({
            mcpServers: { modem: { url: `${world.server.origin}/mcp` } },
        });
        expect(result.stdout + result.stderr).not.toMatch(SECRET_PATTERN);
    });

    it('prints human text with --format text and a text error with the next command', async () => {
        const signedOut = await world.run(['auth', 'status', '--format', 'text']);
        expect(signedOut.exitCode).toBe(2);
        expect(signedOut.stdout).toBe('');
        expect(signedOut.stderr).toContain('next: modem auth login');

        await signIn();
        const table = await world.run(['integrations', 'list', '--format', 'text']);
        expect(table.stdout).toMatch(/^ {2}○ Slack +slack +not connected$/mu);
        expect(table.stdout).toContain('Connect one: modem integrations connect <slug>');
    });
});

describe('organizations that change under a stored sign-in', () => {
    it('signs in to the organization picked on the claim page, and `org switch` moves every later command to another', async () => {
        const { fake } = world.server;
        fake.memberships.push({ id: 'org_2', workosOrganizationId: 'org_01GLOBEX', slug: 'globex', name: 'Globex', role: 'member' });
        await signIn();

        const switching = await world.run(['org', 'switch', '--no-wait', '--json']);
        expect(switching.data()).toMatchObject({ status: 'pending', email: EMAIL });
        const switched = await world.run(['auth', 'login', '--resume', '--code', fake.approveClaim('globex'), '--json']);

        expect(switched.exitCode).toBe(0);
        expect(switched.data()).toMatchObject({ status: 'signed_in', organization: { slug: 'globex' }, role: 'member' });
        expect((await world.run(['auth', 'status', '--json'])).data()).toMatchObject({ organization: { slug: 'globex' } });
        expect((await world.run(['integrations', 'list', '--json'])).exitCode).toBe(0);
        // The registration the switch replaced was revoked.
        expect(fake.revokedSessions).toHaveLength(1);
    });

    it('stops working, and names the sign-in command, once the person leaves the organization', async () => {
        const { fake } = world.server;
        await signIn();
        fake.memberships = [];

        const refused = await world.run(['integrations', 'list', '--json']);

        expect(refused.exitCode).toBe(2);
        expect(refused.envelope().next_steps).toEqual([{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }]);
    });

    it('stores nothing for a claim approved without an organization, and asks for one to be picked', async () => {
        await world.run(['auth', 'login', '--email', EMAIL, '--no-wait', '--json']);

        const result = await world.run(['auth', 'login', '--resume', '--code', world.server.fake.approveClaim(null), '--json']);

        expect(result.exitCode).toBe(6);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_LOGIN_PENDING', details: { waiting_for: 'organization_selection' } });
        await expect(stat(path.join(world.home, '.modem', 'credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
});

describe('long-running work and concurrency', () => {
    it('`ask --no-wait` returns the run without claiming to wait for it', async () => {
        await signIn();

        const started = await world.run(['ask', 'A long question', '--no-wait', '--json']);

        expect(started.exitCode).toBe(0);
        expect(started.data()).toMatchObject({ status: 'working' });
        expect(started.stderr).toContain('Modem agent run started. Get its answer with:\n  modem ask --conversation ');
        expect(started.stderr).not.toMatch(/Ctrl-C|wait/iu);
    });

    it('Ctrl-C during `modem ask` leaves the run going and prints how to resume and cancel it', async () => {
        await signIn();
        world.server.fake.agentPollsUntilComplete = 10_000;

        const running = world.start(['ask', 'A long question', '--json']);
        await running.stderrContains('Still working');
        running.child.kill('SIGINT');
        const interrupted = await running.finished;

        expect(interrupted.exitCode).toBe(6);
        const resumeArgv = interrupted.envelope().next_steps?.[0]?.argv ?? [];
        expect(interrupted.envelope().error?.code).toBe('CLI_AGENT_RUN_INTERRUPTED');
        expect(resumeArgv.slice(0, 3)).toEqual(['modem', 'ask', '--conversation']);
        expect(world.server.fake.agentRuns[0]?.status).toBe('working');

        // The run is still there: finish it server-side and resume with the printed command.
        world.server.fake.agentPollsUntilComplete = 0;
        const resumed = await world.run([...resumeArgv.slice(1), '--json']);
        expect(resumed.exitCode).toBe(0);
        expect(resumed.data()).toMatchObject({ status: 'completed' });
    });

    it('two processes refreshing the same expired sign-in both succeed and leave a working sign-in', async () => {
        await signIn();
        world.server.fake.expireAccessTokens();

        const [first, second] = await Promise.all([world.run(['auth', 'status', '--json']), world.run(['integrations', 'list'])]);

        expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
        const after = await world.run(['auth', 'status', '--json']);
        expect(after.exitCode).toBe(0);
        expect(after.data()).toMatchObject({ person: { email: 'ada@example.test' } });
    });

    it('talks to an MCP server that answers with event streams and issues sessions', async () => {
        await signIn();
        world.server.fake.mcpResponseMode = 'sse';
        world.server.fake.mcpUseSessions = true;
        world.server.fake.mcpProgressMessages = ['Searching docs'];

        const result = await world.run(['mcp', 'call', 'modem_docs', '--input', '{"query":"sso"}']);

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Searching docs');
        expect(result.data()).toMatchObject({ tool: 'modem_docs', structured_content: { pages: expect.any(Array) } });
        expect(world.server.fake.requestsTo('/mcp').at(-1)).toMatchObject({
            method: 'DELETE',
            sessionId: expect.stringMatching(/^mcp_session_/u),
        });
    });

    it('a writing tool is refused without --yes and runs with it', async () => {
        await signIn();
        const input = '{"topicId":"0c9f8d7e-1111-4222-8333-444455556666","priority":"high"}';

        const refused = await world.run(['mcp', 'call', 'update_topic', '--input', input]);
        const confirmed = await world.run(['mcp', 'call', 'update_topic', '--input', input, '--yes']);

        expect(refused.exitCode).toBe(3);
        expect(refused.envelope().error?.code).toBe('CLI_CONFIRMATION_REQUIRED');
        expect(confirmed.exitCode).toBe(0);
    });
});

describe('onboarding telemetry, profiles and the claude CLI, end to end', () => {
    const TELEMETRY_ON = { MODEM_TELEMETRY: '1' };

    it('reports one setup journey across separate processes under one run id, with the notice shown once', async () => {
        const { fake } = world.server;
        const run = (...argv: string[]): Promise<CliProcessResult> => world.run(argv, { env: TELEMETRY_ON });

        const guide = await run('init');
        await run('auth', 'login', '--email', EMAIL, '--no-wait', '--json');
        const signedIn = await run('auth', 'login', '--resume', '--code', fake.approveClaim(), '--json');
        await run('integrations', 'connect', 'slack', '--no-wait', '--json');
        fake.connectIntegration('slack');
        const status = await run('status', '--json');
        await run('status', '--json');

        expect(fake.telemetryEvents.map((event) => event.event)).toEqual([
            'init_started',
            'login_started',
            'login_completed',
            'integration_connect_started',
            'setup_completed',
        ]);
        expect(new Set(fake.telemetryEvents.map((event) => event.run_id)).size).toBe(1);
        expect(fake.telemetryEvents[0]).toMatchObject({ os: process.platform });
        // No event carries a credential, before or after sign-in.
        expect(fake.telemetryEvents.every((event) => event.authorization === null)).toBe(true);
        expect(guide.stderr).toContain('MODEM_TELEMETRY=0');
        expect(guide.stdout).toContain('# Set up Modem from a coding agent');
        expect(signedIn.stderr).not.toContain('MODEM_TELEMETRY=0');
        expect(status.data()).toMatchObject({ ready: true });
        expect((await stat(path.join(world.home, '.modem', 'telemetry.json'))).mode & 0o777).toBe(0o600);
        expect(
            fake.requests
                .filter((request) => request.path === '/api/cli/events')
                .map((request) => request.body)
                .join('\n'),
        ).not.toMatch(/ada@example\.test|Acme|fake_signature/u);
    });

    it('a stalled telemetry endpoint changes neither the output nor the exit code, and holds the process only briefly', async () => {
        world.server.fake.telemetryHangs = true;
        const startedAt = Date.now();

        const result = await world.run(['init'], { env: TELEMETRY_ON });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('# Set up Modem from a coding agent');
        expect(Date.now() - startedAt).toBeLessThan(6000);
        expect(world.server.fake.requestsTo('/api/cli/events')).toHaveLength(1);
    });

    it('DO_NOT_TRACK sends nothing and writes no telemetry state', async () => {
        const result = await world.run(['init'], { env: { MODEM_TELEMETRY: '1', DO_NOT_TRACK: '1' } });

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        expect(world.server.fake.requests).toEqual([]);
        await expect(stat(path.join(world.home, '.modem', 'telemetry.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('keeps a named profile signed in beside a signed-out default profile', async () => {
        const { origin } = world.server;
        // The world points the default profile at the fake through the endpoint variables; clearing them lets the profile decide.
        const profileOnly = { MODEM_APP_URL: '', MODEM_API_URL: '', MODEM_MCP_URL: '' };
        const run = (...argv: string[]): Promise<CliProcessResult> => world.run(argv, { env: profileOnly });

        const added = await run('profile', 'add', 'local', '--app-url', origin, '--api-url', `${origin}/v1`, '--mcp-url', `${origin}/mcp`);
        expect(added.exitCode).toBe(0);
        await run('--profile', 'local', 'auth', 'login', '--email', EMAIL, '--no-wait', '--json');
        expect(
            (await run('--profile', 'local', 'auth', 'login', '--resume', '--code', world.server.fake.approveClaim(), '--json')).exitCode,
        ).toBe(0);

        const named = await run('status', '--json', '--profile', 'local');
        const byEnvironment = await world.run(['auth', 'status', '--json'], { env: { ...profileOnly, MODEM_PROFILE: 'local' } });
        const standard = await world.run(['auth', 'status', '--json']);

        expect(named.data()).toMatchObject({ profile: 'local', auth: { state: 'signed_in' }, organization: { slug: 'acme' } });
        expect(byEnvironment.data()).toMatchObject({ person: { email: 'ada@example.test' } });
        expect(standard.exitCode).toBe(2);
        expect((await stat(path.join(world.home, '.modem', 'profiles', 'local', 'credentials.json'))).mode & 0o777).toBe(0o600);
        await expect(stat(path.join(world.home, '.modem', 'credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await run('profile', 'list', '--json')).data()).toMatchObject({
            profiles: [
                { name: 'default', signed_in: false },
                { name: 'local', signed_in: true },
            ],
        });
    });

    it('refuses a 0.2.x API key file with the sign-in that replaces it, and never sends the key', async () => {
        await mkdir(path.join(world.home, '.modem'), { mode: 0o700 });
        await writeFile(path.join(world.home, '.modem', 'credentials.json'), JSON.stringify({ api_key: world.server.fake.apiKey }), {
            mode: 0o600,
        });

        const result = await world.run(['integrations', 'list']);

        expect(result.exitCode).toBe(2);
        expect(JSON.parse(result.stdout)).toMatchObject({
            ok: false,
            error: { code: 'CLI_AUTH_REQUIRED', details: { reason: 'legacy_api_key' } },
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });
        expect(world.server.fake.requests.some((request) => request.authorization?.includes(world.server.fake.apiKey))).toBe(false);
        expect(result.stdout + result.stderr).not.toContain(world.server.fake.apiKey);
    });

    it('registers with Claude Code at user scope by running a `claude` binary found on PATH', async () => {
        // A stand-in binary: it records its arguments and, for `mcp add`, writes the user-scope entry where
        // the real one does. The real binary is covered by `pnpm test:hosts`; it is never run here.
        const bin = path.join(world.home, 'bin');
        const log = path.join(world.home, 'claude-calls.log');
        const config = path.join(world.home, '.claude.json');
        await mkdir(bin);
        await writeFile(
            path.join(bin, 'claude'),
            [
                '#!/bin/sh',
                `echo "$*" >> "${log}"`,
                `if [ "$2" = "add" ]; then printf '{"mcpServers":{"modem":{"type":"http","url":"%s"}}}' "$8" > "${config}"; fi`,
                'exit 0',
                '',
            ].join('\n'),
        );
        await chmod(path.join(bin, 'claude'), 0o755);
        const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };

        const installed = await world.run(['mcp', 'install', '--host', 'claude', '--scope', 'user', '--json'], { env });
        const again = await world.run(['mcp', 'install', '--host', 'claude', '--scope', 'user', '--json'], { env });
        const printed = await world.run(['mcp', 'install', '--host', 'claude', '--scope', 'user', '--print', '--json'], { env });
        const status = await world.run(['status', '--json'], { env });

        const addArgv = ['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 'modem', `${world.server.origin}/mcp`];
        expect(installed.data()).toMatchObject({ state: 'installed', changed: true, ran_argv: [addArgv], path: config });
        expect(again.data()).toMatchObject({ state: 'installed', changed: false });
        expect(printed.data()).toMatchObject({ state: 'manual', changed: false, manual_argv: addArgv });
        // One call in all: state comes from the file, so nothing but the change itself starts the binary.
        expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual([addArgv.slice(1).join(' ')]);
        // `modem status` reads the same file, so it now sees Claude Code's user scope.
        expect(status.data()).toMatchObject({ mcp: { hosts: [{ host: 'claude', scope: 'user', path: config }] } });
    });
});
