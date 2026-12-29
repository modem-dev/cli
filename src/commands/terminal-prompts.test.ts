import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { createCliHarness } from '../testing/cli-harness.ts';
import { runFakeClaude } from '../testing/fake-claude.ts';

/** A person at a terminal that can redraw, with Claude Code and Cursor found on the machine. */
const TERMINAL = { stdinIsTTY: true, stdoutIsTTY: true, stderrIsTTY: true };
const FOUND = { [`${TEST_CLI_HOME}/.claude/settings.json`]: '{}', [`${TEST_CLI_HOME}/.cursor/argv.json`]: '{}' };

describe('modem integrations connect, with no slug', () => {
    it('lists what a person at a terminal can connect, and connects what they tick', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, keys: ['down', 'space', 'enter'] } });
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        const result = await harness.run('integrations', 'connect');

        expect(result.exitCode).toBe(0);
        expect(harness.io.frames).toContainEqual([
            'Connect',
            '❯ ○ Linear',
            '  ○ Slack',
            '↑↓ move · space pick · enter continue · esc skip',
        ]);
        expect(result.stderr).toContain('✓ Slack is connected.');
        expect(result.stdout).toBe('');
    });

    it('is a usage error anywhere a person cannot be asked', async () => {
        const piped = await createCliHarness().run('integrations', 'connect');
        const asJson = await createCliHarness({ io: TERMINAL }).run('integrations', 'connect', '--json');
        const agent = await createCliHarness({ io: { ...TERMINAL, env: { CLAUDECODE: '1' } } }).run('integrations', 'connect', '--json');

        for (const result of [piped, asJson, agent]) {
            expect(result.exitCode).toBe(3);
            expect(result.envelope().error).toMatchObject({ code: 'CLI_ARGUMENT_REQUIRED', message: "missing required argument 'slug'" });
        }
    });
});

describe('modem skill install, with no scope', () => {
    it('asks a person at a terminal which coding agents, with the ones found ticked', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, files: FOUND, keys: ['enter'] } });

        const result = await harness.run('skill', 'install');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(`✓ Claude Code: Installed in ${TEST_CLI_HOME}/.claude/skills/modem-cli`);
        expect(result.stderr).toContain(`✓ Cursor: Installed in ${TEST_CLI_HOME}/.cursor/skills/modem-cli`);
        expect((await harness.run('skill', 'install')).stderr).toContain('✓ Already installed for Claude Code, Cursor.');
    });

    it('is a usage error with a host named, or where a person cannot be asked', async () => {
        const withHost = await createCliHarness({ io: TERMINAL }).run('skill', 'install', '--host', 'claude', '--json');
        const piped = await createCliHarness().run('skill', 'install');

        for (const result of [withHost, piped]) {
            expect(result.exitCode).toBe(3);
            expect(result.envelope().error).toMatchObject({
                code: 'CLI_OPTION_REQUIRED',
                message: "required option '--scope <scope>' not specified",
            });
        }
    });
});

describe('modem skill status on a terminal', () => {
    it('says for each coding agent where the skill is, and marks a copy that needs attention', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude,cursor');
        await harness.run('skill', 'install', '--scope', 'project', '--host', 'claude');
        const markerPath = `${TEST_CLI_HOME}/.cursor/skills/modem-cli/.modem-skill.json`;
        harness.io.files.set(markerPath, (harness.io.files.get(markerPath) ?? '').replace(/"version": "[^"]+"/u, '"version": "0.2.1"'));

        const { stdout } = await harness.run('skill', 'status');

        expect(stdout).toContain(
            [
                'Modem skill',
                '',
                '  ✓ Claude Code   user: installed, project: installed',
                '  ○ Codex         not installed',
                '  ! Cursor        user: outdated',
                '  ○ Gemini CLI    not installed',
                '  ○ Other agents  not installed',
                '',
                'Bundled with this CLI: ',
            ].join('\n'),
        );
    });
});

describe('modem mcp install, with no host or scope', () => {
    it('asks a person at a terminal which coding agents, and registers with the ones found', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, files: FOUND, keys: ['enter'], runCommand: runFakeClaude } });

        const result = await harness.run('mcp', 'install');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('✓ Claude Code: Registered by running');
        expect(result.stderr).toContain(`✓ Cursor: Registered in ${TEST_CLI_HOME}/.cursor/mcp.json`);
        expect(harness.io.frames).toContainEqual(['Registering with Cursor…']);
    });

    it('is a usage error that names what is missing everywhere else', async () => {
        const piped = await createCliHarness().run('mcp', 'install');
        const noScope = await createCliHarness({ io: TERMINAL }).run('mcp', 'install', '--host', 'cursor', '--json');
        const uninstall = await createCliHarness({ io: TERMINAL }).run('mcp', 'uninstall', '--json');

        expect(piped.envelope().error).toMatchObject({
            code: 'CLI_OPTION_REQUIRED',
            message: "required option '--host <host>' not specified",
        });
        expect(noScope.envelope().error).toMatchObject({
            code: 'CLI_OPTION_REQUIRED',
            message: "required option '--scope <scope>' not specified",
        });
        expect(uninstall.envelope().error?.code).toBe('CLI_OPTION_REQUIRED');
        expect([piped.exitCode, noScope.exitCode, uninstall.exitCode]).toEqual([3, 3, 3]);
    });
});

describe('modem mcp status, with no host', () => {
    it('reports every coding agent at every scope it has', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user');

        const json = await harness.run('mcp', 'status', '--json');
        const text = await harness.run('mcp', 'status');

        expect(json.data()).toMatchObject({
            url: 'https://mcp.modem.dev/mcp',
            hosts: {
                claude: { project: { state: 'absent' }, user: { state: 'absent' } },
                cursor: { user: { state: 'installed' } },
                codex: { project: null, user: { state: 'absent' } },
            },
        });
        expect(text.stdout).toBe(
            [
                'Modem MCP server: https://mcp.modem.dev/mcp',
                '',
                '  ○ Claude Code  not registered',
                '  ✓ Cursor       user: registered',
                '  ○ Codex        not registered',
                '',
            ].join('\n'),
        );
    });

    it('marks an entry that is not the one this CLI writes, and refuses a scope with no host', async () => {
        const harness = createCliHarness({
            io: {
                stdoutIsTTY: true,
                files: { [`${TEST_CLI_HOME}/.cursor/mcp.json`]: '{"mcpServers":{"modem":{"url":"https://example.test/mcp"}}}' },
            },
        });

        expect((await harness.run('mcp', 'status')).stdout).toContain('  ! Cursor       user: different url');
        expect((await harness.run('mcp', 'status', '--scope', 'user', '--json')).envelope().error?.code).toBe('CLI_USAGE_ERROR');
    });
});
