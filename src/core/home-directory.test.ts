import { createCliHarness, type CliHarness } from '../testing/cli-harness.ts';

/** A machine with an API key and no `HOME`, whose account has `accountHome` or no home directory at all. */
function createHomelessHarness(accountHome?: string): CliHarness {
    return createCliHarness({ signedIn: false, io: { accountHome, env: { HOME: undefined, MODEM_API_KEY: 'modem_fake_ci_key' } } });
}

describe('a command run without HOME', () => {
    it('uses the account home directory for user-scoped files', async () => {
        const harness = createHomelessHarness('/accounts/ada');

        const mcp = await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user');
        const skill = await harness.run('skill', 'install', '--host', 'claude', '--scope', 'user');
        const status = await harness.run('status');

        expect(mcp.data()).toMatchObject({ path: '/accounts/ada/.cursor/mcp.json' });
        expect(skill.data()).toMatchObject({ path: '/accounts/ada/.claude/skills/modem-cli' });
        expect(status.data()).toMatchObject({
            mcp: { hosts: [{ host: 'cursor', scope: 'user' }] },
            skill: [{ host: 'claude', scope: 'user' }],
        });
    });
});

describe('a command run with no home directory at all', () => {
    it.each([
        [['mcp', 'install', '--host', 'cursor', '--scope', 'user']],
        [['mcp', 'status', '--host', 'codex', '--scope', 'user']],
        [['skill', 'install', '--host', 'agents', '--scope', 'user']],
    ])('refuses %j', async (argv) => {
        const result = await createHomelessHarness().run(...argv);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_HOME_REQUIRED', message: expect.stringContaining('set HOME') });
    });

    it.each([
        [['mcp', 'install', '--host', 'cursor', '--scope', 'project']],
        [['mcp', 'status', '--host', 'cursor', '--scope', 'project']],
        [['skill', 'install', '--host', 'agents', '--scope', 'project']],
        [['skill', 'status']],
        [['status']],
        [['auth', 'status']],
        [['mcp', 'tools']],
        [['api', 'GET', '/whoami']],
    ])('still runs %j', async (argv) => {
        expect((await createHomelessHarness().run(...argv)).exitCode).toBe(0);
    });
});
