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

    it('renders a table on a terminal with the command that connects each row', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.connectIntegration('linear', 'Acme Linear');

        const result = await harness.run('integrations', 'list');

        expect(result.stdout).toBe(
            [
                'SLUG        NAME        STATE          DETAIL',
                'slack       Slack       not-connected  modem integrations connect slack',
                'salesforce  Salesforce  locked         requires the enterprise plan',
                'linear      Linear      connected      Acme Linear',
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
            next_steps: [{ action: 'resume', argv: ['modem', 'integrations', 'connect', 'slack', '--no-open'] }],
        });
        expect(harness.clock.sleeps).toEqual([5000, 5000, 2000]);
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
