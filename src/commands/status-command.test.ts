import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { MODEM_CLI_SKILL_PATH, MODEM_CLI_VERSION } from '../package-assets.ts';
import { createCliHarness } from '../testing/cli-harness.ts';
import { SKILL_COPY_MARKER_FILE } from './skill-copy.ts';

describe('modem status', () => {
    it('reports a finished setup as ready with nothing mandatory left', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        harness.io.links.set(`${TEST_CLI_HOME}/.claude/skills/modem-cli`, MODEM_CLI_SKILL_PATH);
        await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user');

        const result = await harness.run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({
            ready: true,
            cli_version: MODEM_CLI_VERSION,
            auth: { state: 'signed_in', person: { email: 'ada@example.test', name: 'Ada Example' } },
            organization: { state: 'selected', slug: 'acme', name: 'Acme' },
            integrations: { state: 'connected', connected: ['slack'], connectable: ['linear'] },
            mcp: {
                url: 'https://mcp.modem.dev/mcp',
                state: 'reachable',
                tool_count: 6,
                hosts: [{ host: 'cursor', scope: 'user', path: `${TEST_CLI_HOME}/.cursor/mcp.json` }],
            },
            skill: [{ host: 'claude', scope: 'user', path: `${TEST_CLI_HOME}/.claude/skills/modem-cli`, state: 'linked' }],
            next_steps: [],
        });
    });

    it('exits 0 when signed out and says to sign in first', async () => {
        const result = await createCliHarness({ signedIn: false }).run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({
            ready: false,
            auth: { state: 'signed_out', code: 'CLI_AUTH_REQUIRED' },
            organization: { state: 'unknown' },
            integrations: { state: 'unknown' },
            mcp: { state: 'unknown' },
            next_steps: [
                { step: 'sign_in', argv: ['modem', 'auth', 'login'] },
                { step: 'install_skill', argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'agents'] },
            ],
        });
    });

    it('points at connecting an integration when none is connected', async () => {
        const result = await createCliHarness().run('status');

        expect(result.data()).toMatchObject({
            ready: false,
            integrations: { state: 'none_connected', connected: [], connectable: ['slack', 'linear'] },
            next_steps: expect.arrayContaining([
                { step: 'connect_integration', detail: expect.any(String), argv: ['modem', 'integrations', 'connect', 'slack'] },
            ]),
        });
    });

    it('points at signing in again once the person has left the organization they signed in to', async () => {
        const harness = createCliHarness();
        harness.fake.memberships = [{ id: 'org_2', workosOrganizationId: 'org_01GLOBEX', slug: 'globex', name: 'Globex', role: 'member' }];

        const result = await harness.run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({
            ready: false,
            // Modem refuses the agent's token once its person has left; the CLI cannot tell that from any other refusal.
            auth: { state: 'signed_out' },
            organization: { state: 'unknown' },
            next_steps: expect.arrayContaining([{ step: 'sign_in', detail: 'Sign in to Modem', argv: ['modem', 'auth', 'login'] }]),
        });
    });

    it('keeps reporting the rest when the MCP server is down', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        harness.fake.failNext('/mcp', () => Response.json({ error: 'Service Unavailable' }, { status: 503 }), 5);

        const result = await harness.run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ ready: true, mcp: { state: 'unreachable', code: 'CLI_MCP_UNAVAILABLE' } });
    });

    it('reports an API key from the environment', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        expect((await harness.run('status')).data()).toMatchObject({
            auth: { state: 'api_key' },
            organization: { state: 'selected', slug: 'acme' },
        });
    });

    it('reports a current skill copy without a next step', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');

        const result = await harness.run('status');

        const path = `${TEST_CLI_HOME}/.claude/skills/modem-cli`;
        expect(result.data()).toMatchObject({
            skill: [{ host: 'claude', scope: 'user', path, state: 'copied', version: MODEM_CLI_VERSION }],
            next_steps: [],
        });
    });

    it('reports a copy an older CLI wrote and says to install again, without rewriting it', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.connectIntegration('slack');
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');
        const markerPath = `${TEST_CLI_HOME}/.claude/skills/modem-cli/${SKILL_COPY_MARKER_FILE}`;
        const marker = harness.io.files.get(markerPath) ?? '';
        harness.io.files.set(markerPath, marker.replace(`"version": "${MODEM_CLI_VERSION}"`, '"version": "0.2.1"'));
        const filesBefore = new Map(harness.io.files);

        const json = await harness.run('status', '--json');
        const text = await harness.run('status');

        expect(json.data()).toMatchObject({
            skill: [{ host: 'claude', scope: 'user', state: 'outdated', version: '0.2.1' }],
            next_steps: [
                {
                    step: 'update_skill',
                    detail: 'Update the Modem skill copy for claude (user), written by CLI 0.2.1',
                    argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'claude'],
                },
            ],
        });
        expect(text.stdout).toContain('[x] Skill installed for: claude (user, outdated)');
        expect(text.stdout).toContain(
            'Update the Modem skill copy for claude (user), written by CLI 0.2.1: modem skill install --scope user --host claude',
        );
        expect(harness.io.files).toEqual(filesBefore);
    });

    it('renders a checklist with the next command on a terminal', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });

        const result = await harness.run('status');

        expect(result.stdout).toBe(
            [
                'Modem setup is not finished.',
                '',
                '[x] Sign-in: signed in as ada@example.test',
                '[x] Organization: Acme (acme)',
                '[ ] Integrations: none connected yet',
                '[x] MCP server: reachable, 6 tools',
                '[ ] MCP registered in: no coding agent (optional)',
                '[ ] Skill installed for: no coding agent (optional)',
                '',
                'Next:',
                '  Connect a source of customer conversations: modem integrations connect slack',
                '  Optional: install the Modem skill so your coding agent knows these commands: modem skill install --scope user --host agents',
                '',
            ].join('\n'),
        );
    });
});
