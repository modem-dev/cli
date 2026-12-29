import { createCliHarness } from '../testing/cli-harness.ts';

describe('modem integrations list', () => {
    it('returns the API rows in the standard envelope with pagination', async () => {
        const result = await createCliHarness().run('integrations', 'list');

        expect(result.exitCode).toBe(0);
        expect(result.envelope()).toMatchObject({
            ok: true,
            data: [
                expect.objectContaining({ slug: 'slack', state: 'not-connected', connectUrl: '/connect/slack' }),
                expect.objectContaining({ slug: 'salesforce', state: 'locked', requiredPlan: 'enterprise' }),
                expect.objectContaining({ slug: 'linear' }),
            ],
            meta: { operation_id: 'integrations.list', pagination: { total_count: 3, complete: true } },
        });
    });

    it('lists what is connected first on a terminal, and says once how to connect the rest', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.connectIntegration('linear', 'Acme Linear');

        const result = await harness.run('integrations', 'list');

        expect(result.stdout).toBe(
            [
                '  ✓ Linear      linear      Acme Linear',
                '  ○ Slack       slack       not connected',
                '  ○ Salesforce  salesforce  requires the enterprise plan',
                '',
                'Connect one: modem integrations connect <slug>',
                '',
            ].join('\n'),
        );
    });
});

describe('modem integrations connect', () => {
    it('prints the absolute connect URL, then polls the list until the integration is connected', async () => {
        const harness = createCliHarness();
        // Reads: the initial lookup, then two polls before the dashboard reports the connection.
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        const result = await harness.run('integrations', 'connect', 'slack');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('https://app.modem.dev/connect/slack');
        expect(result.data()).toEqual({
            slug: 'slack',
            display_name: 'Slack',
            status: 'connected',
            already_connected: false,
            external_name: 'Acme workspace',
            connected_at: expect.any(String),
        });
        expect(harness.clock.sleeps).toEqual([5000, 5000]);
        expect(harness.io.commands).toEqual([]);
    });

    it('opens the browser for a person at a terminal', async () => {
        const harness = createCliHarness({ io: { stderrIsTTY: true, runCommand: () => ({ code: 0, stdout: '', stderr: '' }) } });
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 2 };

        await harness.run('integrations', 'connect', 'slack', '--json');

        expect(harness.io.commands).toEqual([expect.objectContaining({ args: ['https://app.modem.dev/connect/slack'] })]);
    });

    it('shows the link before it tries to open a browser, which may hang', async () => {
        const shownWhenOpened: string[] = [];
        const harness = createCliHarness({
            io: {
                stderrIsTTY: true,
                runCommand: () => {
                    shownWhenOpened.push(harness.io.stderr.join(''));
                    return { code: 0, stdout: '', stderr: '' };
                },
            },
        });

        const result = await harness.run('integrations', 'connect', 'slack', '--no-wait', '--json');

        expect(result.data()).toMatchObject({ browser_opened: true });
        expect(shownWhenOpened).toEqual([expect.stringContaining('https://app.modem.dev/connect/slack')]);
    });

    it('returns at once with --no-wait: the URL and the command that checks later, and no claim of success', async () => {
        const harness = createCliHarness();

        const result = await harness.run('integrations', 'connect', 'slack', '--no-wait');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({
            slug: 'slack',
            display_name: 'Slack',
            status: 'pending',
            connect_url: 'https://app.modem.dev/connect/slack',
            browser_opened: false,
            resume_argv: ['modem', 'integrations', 'connect', 'slack', '--no-open'],
        });
        expect(harness.clock.sleeps).toEqual([]);
    });

    it('exits 6 with a resumable result when the wait times out', async () => {
        const harness = createCliHarness();

        const result = await harness.run('integrations', 'connect', 'slack', '--timeout', '12', '--interval', '5');

        expect(result.exitCode).toBe(6);
        expect(result.envelope()).toMatchObject({
            ok: false,
            error: {
                code: 'CLI_INTEGRATION_CONNECT_PENDING',
                retryable: true,
                details: { slug: 'slack', connect_url: 'https://app.modem.dev/connect/slack', timeout_seconds: 12 },
            },
            next_steps: [{ action: 'resume', argv: ['modem', 'integrations', 'connect', 'slack', '--no-open', '--timeout', '12'] }],
        });
        expect(harness.clock.sleeps).toEqual([5000, 5000, 2000]);
    });

    it('keeps waiting through a failed poll, backing off and honouring Retry-After', async () => {
        const harness = createCliHarness();
        let reads = 0;
        harness.fake.onRequest = (request) => {
            if (!request.path.includes('integrations')) return;
            reads += 1;
            if (reads === 2) harness.fake.failNext(request.path, () => new Response('', { status: 503 }));
            if (reads === 3) harness.fake.failNext(request.path, () => new Response('', { status: 429, headers: { 'retry-after': '20' } }));
            if (reads === 4) harness.fake.connectIntegration('slack');
        };

        const result = await harness.run('integrations', 'connect', 'slack');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ status: 'connected' });
        expect(harness.clock.sleeps).toEqual([5000, 5000, 20_000]);
        expect(result.stderr).toContain('The integration list could not be read (HTTP_429); trying again.');
    });

    it.each(['60', '100000'])('stops instead of asking again before a Retry-After of %s that ends past the timeout', async (retryAfter) => {
        const harness = createCliHarness();
        let reads = 0;
        harness.fake.onRequest = (request) => {
            if (!request.path.includes('integrations')) return;
            reads += 1;
            if (reads < 2) return;
            harness.fake.failNext(request.path, () => new Response('', { status: 429, headers: { 'retry-after': retryAfter } }));
        };

        const result = await harness.run('integrations', 'connect', 'slack', '--timeout', '10');

        expect(reads).toBe(2);
        expect(harness.clock.sleeps).toEqual([5000]);
        expect(result.exitCode).toBe(6);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_INTEGRATION_CONNECT_PENDING', retryable: true },
            next_steps: [{ action: 'resume', argv: ['modem', 'integrations', 'connect', 'slack', '--no-open', '--timeout', '10'] }],
        });
        expect(result.stderr).toContain('(HTTP_429), and the server asked not to be asked again before the timeout.');
        expect(result.stderr).not.toContain('trying again');
    });

    it('asks once more when a Retry-After ends exactly at the timeout', async () => {
        const harness = createCliHarness();
        let reads = 0;
        harness.fake.onRequest = (request) => {
            if (!request.path.includes('integrations')) return;
            reads += 1;
            if (reads === 2) harness.fake.failNext(request.path, () => new Response('', { status: 429, headers: { 'retry-after': '20' } }));
            if (reads === 3) harness.fake.connectIntegration('slack');
        };

        const result = await harness.run('integrations', 'connect', 'slack', '--timeout', '25');

        expect(result.data()).toMatchObject({ status: 'connected' });
        expect(harness.clock.sleeps).toEqual([5000, 20_000]);
    });

    it('stops at the deadline with the resume command when every poll fails', async () => {
        const harness = createCliHarness();
        let reads = 0;
        harness.fake.onRequest = (request) => {
            if (!request.path.includes('integrations')) return;
            reads += 1;
            if (reads > 1) harness.fake.failNext(request.path, () => new Response('', { status: 503 }));
        };

        const result = await harness.run('integrations', 'connect', 'slack', '--timeout', '30', '--interval', '7');

        expect(result.exitCode).toBe(6);
        expect(result.envelope().next_steps).toEqual([
            {
                action: 'resume',
                argv: ['modem', 'integrations', 'connect', 'slack', '--no-open', '--timeout', '30', '--interval', '7'],
            },
        ]);
    });

    it.each([
        ['a poll the server refuses', 403, 3],
        ['Ctrl-C', undefined, 130],
    ])('%s ends the wait with what was being connected and how to resume', async (_name, status, exitCode) => {
        const harness = createCliHarness();
        let reads = 0;
        harness.fake.onRequest = (request) => {
            if (!request.path.includes('integrations')) return;
            reads += 1;
            if (reads !== 2) return;
            if (status === undefined) harness.io.interrupt();
            else harness.fake.failNext(request.path, () => new Response('', { status }));
        };

        const result = await harness.run('integrations', 'connect', 'slack');

        expect(result.exitCode).toBe(exitCode);
        const resumeArgv = ['modem', 'integrations', 'connect', 'slack', '--no-open'];
        expect(result.envelope().error).toMatchObject({
            details: { slug: 'slack', connect_url: 'https://app.modem.dev/connect/slack', resume_argv: resumeArgv },
        });
        expect(result.envelope().next_steps?.length).toBe(1);
    });

    it('reports an integration that is already connected without opening anything', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');

        const result = await harness.run('integrations', 'connect', 'slack');

        expect(result.data()).toMatchObject({ status: 'connected', already_connected: true });
        expect(result.stderr).toBe('');
    });

    it('refuses a plan-locked integration and names the plan', async () => {
        const result = await createCliHarness().run('integrations', 'connect', 'salesforce');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_INTEGRATION_LOCKED',
            message: 'Salesforce requires the enterprise plan; upgrade before connecting it',
            details: { required_plan: 'enterprise', settings_url: 'https://app.modem.dev/settings/integrations/salesforce' },
        });
    });

    it('refuses an integration with nothing to connect, and one that does not exist', async () => {
        const harness = createCliHarness();
        const linear = harness.fake.integrations.find((row) => row.slug === 'linear');
        if (linear !== undefined) linear.connectUrl = undefined;

        expect((await harness.run('integrations', 'connect', 'linear')).envelope().error?.code).toBe('CLI_INTEGRATION_NOT_CONNECTABLE');
        const missing = await harness.run('integrations', 'connect', 'zendesk');
        expect(missing.exitCode).toBe(4);
        expect(missing.envelope()).toMatchObject({
            error: { code: 'CLI_INTEGRATION_NOT_FOUND' },
            next_steps: [{ argv: ['modem', 'integrations', 'list'] }],
        });
    });

    it('never follows a connect URL that would leave the dashboard origin', async () => {
        const harness = createCliHarness();
        const slack = harness.fake.integrations.find((row) => row.slug === 'slack');
        if (slack !== undefined) slack.connectUrl = '//attacker.example/steal';

        const result = await harness.run('integrations', 'connect', 'slack');

        expect(result.envelope().error?.code).toBe('CLI_INTEGRATION_NOT_CONNECTABLE');
        expect(result.stderr).not.toContain('attacker.example');
    });

    it('warns a non-admin that only an admin can connect, and still hands over the URL', async () => {
        const harness = createCliHarness();
        harness.fake.memberships = [{ id: 'org_1', workosOrganizationId: 'org_01ACME', slug: 'acme', name: 'Acme', role: 'member' }];

        const result = await harness.run('integrations', 'connect', 'slack', '--no-wait');

        expect(result.data()).toMatchObject({
            status: 'pending',
            warning: 'only an organization admin can connect integrations, and your role is member; send the URL to an admin',
        });
    });

    it('rejects a malformed slug before any request', async () => {
        const harness = createCliHarness();

        const result = await harness.run('integrations', 'connect', 'Slack/../x');

        expect(result.exitCode).toBe(3);
        expect(harness.fake.requestsTo('/v1/integrations')).toHaveLength(0);
    });
});

describe('modem integrations on a terminal', () => {
    const terminal = { io: { stdoutIsTTY: true } };

    it('says what is still to do, what connected, and what was connected already', async () => {
        const harness = createCliHarness(terminal);
        harness.fake.memberships = [{ id: 'org_1', workosOrganizationId: 'org_01ACME', slug: 'acme', name: 'Acme', role: 'member' }];

        const pending = await harness.run('integrations', 'connect', 'slack', '--no-wait');
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };
        const connected = await harness.run('integrations', 'connect', 'slack');
        const already = await harness.run('integrations', 'connect', 'slack');

        expect(pending.stdout).toBe(
            [
                'Slack is not connected yet.',
                'Open: https://app.modem.dev/connect/slack',
                'Note: only an organization admin can connect integrations, and your role is member; send the URL to an admin',
                'Then check: modem integrations connect slack --no-open',
                '',
            ].join('\n'),
        );
        expect(connected.stdout).toBe('Slack is connected (Acme workspace).\n');
        expect(already.stdout).toBe('Slack is already connected (Acme workspace).\n');
    });

    it('shows health issues, a lock without a named plan, and a row only the dashboard can connect', async () => {
        const harness = createCliHarness(terminal);
        harness.fake.connectIntegration('slack', 'Acme workspace');
        for (const row of harness.fake.integrations) {
            if (row.slug === 'slack') {
                row.healthIssues = [
                    { code: 'token_expired', message: 'The Slack token expired', severity: 'error' },
                    { code: 'stalled', message: 'No events for 3 days', severity: 'warning' },
                ];
            }
            if (row.slug === 'salesforce') row.requiredPlan = undefined;
            if (row.slug === 'linear') row.connectUrl = undefined;
        }

        const { stdout } = await harness.run('integrations', 'list');

        expect(stdout).toBe(
            [
                '  ! Slack       slack       Acme workspace — The Slack token expired; No events for 3 days',
                '  ○ Linear      linear      connect in the dashboard',
                '  ○ Salesforce  salesforce  requires a higher plan',
                '',
            ].join('\n'),
        );
    });

    it('lists every page the same way with --all', async () => {
        const harness = createCliHarness(terminal);

        const { stdout } = await harness.run('integrations', 'list', '--limit', '2', '--all');

        expect(stdout).toBe(
            [
                '  ○ Linear      linear      not connected',
                '  ○ Slack       slack       not connected',
                '  ○ Salesforce  salesforce  requires the enterprise plan',
                '',
                'Connect one: modem integrations connect <slug>',
                '',
            ].join('\n'),
        );
    });

    it('names the profile in the command that connects a row', async () => {
        const harness = createCliHarness(terminal);
        await harness.run('profile', 'add', 'staging');
        await harness.run('--profile', 'staging', 'auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await harness.run('--profile', 'staging', 'auth', 'login', '--resume', '--code', harness.fake.approveClaim());

        const { stdout } = await harness.run('--profile', 'staging', 'integrations', 'list');

        expect(stdout).toMatch(/^Connect one: modem --profile staging integrations connect <slug>$/mu);
    });

    it('says on stderr that a page is not the whole list', async () => {
        const harness = createCliHarness(terminal);

        const partial = await harness.run('integrations', 'list', '--limit', '2');
        const last = await harness.run('integrations', 'list', '--limit', '2', '--page', '2');
        const all = await harness.run('integrations', 'list', '--limit', '2', '--all');
        const json = await harness.run('integrations', 'list', '--limit', '2', '--json');

        expect(partial.stderr).toBe('2 of 3 shown; use --page or --all\n');
        expect([last.stderr, all.stderr, json.stderr]).toEqual(['', '', '']);
    });

    it('says when nothing matched', async () => {
        const harness = createCliHarness(terminal);
        harness.fake.integrations = [];

        expect((await harness.run('integrations', 'list')).stdout).toBe('No integrations matched.\n');
    });

    it('still prints rows this CLI does not recognise', async () => {
        const harness = createCliHarness(terminal);
        harness.fake.failNext('/v1/integrations', () =>
            Response.json({ data: [{ slug: 'slack', state: 'paused' }], totalCount: 1, page: 1, limit: 25 }),
        );

        const { stdout } = await harness.run('integrations', 'list');

        expect(stdout).toContain('slack');
        expect(stdout).toContain('paused');
    });
});

describe('modem integrations connect: what the API says', () => {
    const row = (slug: string) => ({
        slug,
        displayName: slug,
        state: 'available',
        healthIssues: [],
        events7d: null,
        settingsUrl: `/settings/${slug}`,
        connectUrl: `/connect/${slug}`,
    });

    it('finds an integration on a later page', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/integrations', () => Response.json({ data: [row('slack')], totalCount: 101, page: 1, limit: 100 }));
        harness.fake.failNext('/v1/integrations', () =>
            Response.json({ data: [row('slack-connect')], totalCount: 101, page: 2, limit: 100 }),
        );

        const result = await harness.run('integrations', 'connect', 'slack-connect', '--no-wait');

        expect(result.data()).toMatchObject({ slug: 'slack-connect', status: 'pending' });
        expect(harness.fake.requestsTo('/v1/integrations')).toHaveLength(2);
    });

    it('fails on a list it cannot read instead of saying the integration does not exist', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/integrations', () => Response.json({ integrations: [] }));

        const result = await harness.run('integrations', 'connect', 'slack');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error?.code).toBe('CLI_RESPONSE_INVALID');
    });

    it('names a row it cannot read instead of leaving it out', async () => {
        const harness = createCliHarness();
        const unreadable = { ...row('slack'), state: 'paused' };
        harness.fake.failNext('/v1/integrations', () => Response.json({ data: [unreadable], totalCount: 1, page: 1, limit: 100 }), 2);

        const connect = await harness.run('integrations', 'connect', 'slack');
        const status = await harness.run('status');

        expect(connect.exitCode).toBe(1);
        expect(connect.envelope().error).toMatchObject({
            code: 'CLI_RESPONSE_INVALID',
            message: 'The Modem API returned an integration this CLI cannot read: slack',
            details: { integration: 'slack', field_issues: [expect.objectContaining({ path: '/state' })] },
        });
        expect(status.data()).toMatchObject({ integrations: { state: 'unknown', code: 'CLI_RESPONSE_INVALID' } });
    });

    it('names an unreadable row by position when its slug is not safe to repeat', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/integrations', () =>
            Response.json({ data: [row('slack'), { slug: 'a\nb' }], totalCount: 2, page: 1, limit: 100 }),
        );

        const { error } = (await harness.run('integrations', 'connect', 'slack')).envelope();

        expect(error?.message).toBe('The Modem API returned an integration this CLI cannot read: row 2 of page 1');
    });

    it('finishes a wait on an integration that produces no events', async () => {
        const harness = createCliHarness();
        const slack = harness.fake.integrations.find((candidate) => candidate.slug === 'slack');
        if (slack !== undefined) slack.events7d = null;
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 2 };

        const result = await harness.run('integrations', 'connect', 'slack');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ status: 'connected' });
    });

    it('still hands over the URL when the role could not be read', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/whoami', () => Response.json({ message: 'down' }, { status: 503 }), 10);

        const result = await harness.run('integrations', 'connect', 'slack', '--no-wait');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ status: 'pending', connect_url: 'https://app.modem.dev/connect/slack' });
        expect(result.data().warning).toBeUndefined();
    });

    it.each(['0', '301', 'soon'])('rejects --interval %s before any request', async (interval) => {
        const harness = createCliHarness();

        const result = await harness.run('integrations', 'connect', 'slack', '--interval', interval);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe('CLI_ARGUMENT_INVALID');
        expect(harness.fake.requests).toHaveLength(0);
    });
});
