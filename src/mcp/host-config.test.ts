import { createTestCliIo, TEST_CLI_HOME, type TestCliIo } from '../core/test-cli-io.ts';
import type { CliProtocolObject } from '../output/cli-output.ts';
import { FAKE_CLAUDE_CONFIG_PATH, runFakeClaude } from '../testing/fake-claude.ts';
import { inspectMcpHost, installMcpHost, uninstallMcpHost } from './host-config.ts';

const MCP_URL = new URL('https://mcp.modem.dev/mcp');
const CLAUDE_PROJECT = '/workspace/.mcp.json';
const CURSOR_USER = `${TEST_CLI_HOME}/.cursor/mcp.json`;
const CODEX_USER = `${TEST_CLI_HOME}/.codex/config.toml`;

function createIo(files: Record<string, string> = {}) {
    return createTestCliIo({ env: { HOME: TEST_CLI_HOME }, files });
}

describe('mcp host registration: JSON hosts', () => {
    it('creates .mcp.json for Claude Code with only the server URL', async () => {
        const io = createIo();

        const report = await installMcpHost(io, 'claude', 'project', MCP_URL);

        expect(report).toMatchObject({ state: 'installed', changed: true, path: CLAUDE_PROJECT });
        expect(JSON.parse(io.files.get(CLAUDE_PROJECT) ?? '')).toEqual({
            mcpServers: { modem: { type: 'http', url: 'https://mcp.modem.dev/mcp' } },
        });
        expect([...io.files.keys()].filter((file) => file.includes('modem-tmp'))).toEqual([]);
    });

    it('keeps every other server and top-level key when adding its entry', async () => {
        const existing = { $schema: 'x', mcpServers: { linear: { url: 'https://mcp.linear.app/mcp', headers: { A: 'b' } } } };
        const io = createIo({ [CURSOR_USER]: JSON.stringify(existing) });

        await installMcpHost(io, 'cursor', 'user', MCP_URL);

        expect(JSON.parse(io.files.get(CURSOR_USER) ?? '')).toEqual({
            $schema: 'x',
            mcpServers: { linear: existing.mcpServers.linear, modem: { url: 'https://mcp.modem.dev/mcp' } },
        });
    });

    it('is idempotent: a second install changes nothing', async () => {
        const io = createIo();
        await installMcpHost(io, 'claude', 'project', MCP_URL);
        const before = io.files.get(CLAUDE_PROJECT);

        const report = await installMcpHost(io, 'claude', 'project', MCP_URL);

        expect(report).toMatchObject({ state: 'installed', changed: false });
        expect(io.files.get(CLAUDE_PROJECT)).toBe(before);
    });

    it('repoints its own entry when the server URL changed', async () => {
        const io = createIo({
            [CLAUDE_PROJECT]: JSON.stringify({ mcpServers: { modem: { type: 'http', url: 'http://localhost:8787/mcp' } } }),
        });

        expect(await inspectMcpHost(io, 'claude', 'project', MCP_URL)).toMatchObject({ state: 'different_url' });
        await installMcpHost(io, 'claude', 'project', MCP_URL);

        expect(await inspectMcpHost(io, 'claude', 'project', MCP_URL)).toMatchObject({ state: 'installed' });
    });

    it('refuses to overwrite or remove a "modem" entry it did not write', async () => {
        const foreign = JSON.stringify({ mcpServers: { modem: { command: 'npx', args: ['some-modem-proxy'], env: { TOKEN: 'x' } } } });
        const io = createIo({ [CLAUDE_PROJECT]: foreign });

        await expect(installMcpHost(io, 'claude', 'project', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_CONFIG_CONFLICT' });
        await expect(uninstallMcpHost(io, 'claude', 'project', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_CONFIG_CONFLICT' });
        expect(io.files.get(CLAUDE_PROJECT)).toBe(foreign);
    });

    it.each([
        ['invalid JSON', '{ "mcpServers": { // comment\n } }'],
        ['a non-object document', '[]'],
        ['a non-object mcpServers', '{"mcpServers": []}'],
    ])('refuses a file with %s and leaves it untouched', async (_name, contents) => {
        const io = createIo({ [CLAUDE_PROJECT]: contents });

        await expect(installMcpHost(io, 'claude', 'project', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_CONFIG_UNREADABLE' });
        expect(io.files.get(CLAUDE_PROJECT)).toBe(contents);
    });

    it('uninstall removes exactly its entry and nothing else', async () => {
        const io = createIo({ [CURSOR_USER]: JSON.stringify({ theme: 'dark', mcpServers: { linear: { url: 'https://l' } } }) });
        await installMcpHost(io, 'cursor', 'user', MCP_URL);

        const report = await uninstallMcpHost(io, 'cursor', 'user', MCP_URL);

        expect(report).toMatchObject({ state: 'absent', changed: true });
        expect(JSON.parse(io.files.get(CURSOR_USER) ?? '')).toEqual({ theme: 'dark', mcpServers: { linear: { url: 'https://l' } } });
    });

    it.each([
        ['Claude Code project', 'claude', 'project', CLAUDE_PROJECT],
        ['Cursor user', 'cursor', 'user', CURSOR_USER],
    ] as const)('uninstall deletes the %s file install created, not leaving an empty list', async (_label, host, scope, file) => {
        const io = createIo();
        await installMcpHost(io, host, scope, MCP_URL);

        const report = await uninstallMcpHost(io, host, scope, MCP_URL);

        expect(report).toMatchObject({ state: 'absent', changed: true, path: file });
        expect(io.files.has(file)).toBe(false);
        expect(await inspectMcpHost(io, host, scope, MCP_URL)).toMatchObject({ state: 'absent' });
    });

    it('uninstall keeps a file that holds anything besides its entry, including an empty server list beside other keys', async () => {
        const ours = { type: 'http', url: MCP_URL.toString() };
        const io = createIo({ [CLAUDE_PROJECT]: JSON.stringify({ $schema: 'x', mcpServers: { modem: ours } }) });

        await uninstallMcpHost(io, 'claude', 'project', MCP_URL);

        expect(JSON.parse(io.files.get(CLAUDE_PROJECT) ?? '')).toEqual({ $schema: 'x', mcpServers: {} });
    });

    it('uninstall is a no-op when nothing is registered or the file does not exist', async () => {
        const io = createIo();

        expect(await uninstallMcpHost(io, 'cursor', 'user', MCP_URL)).toMatchObject({ state: 'absent', changed: false });
        expect(io.files.has(CURSOR_USER)).toBe(false);
    });
});

describe('mcp host registration: Claude Code user scope', () => {
    const ADD_ARGV = ['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 'modem', 'https://mcp.modem.dev/mcp'];
    const REMOVE_ARGV = ['claude', 'mcp', 'remove', '--scope', 'user', 'modem'];
    const GET_ARGV = ['claude', 'mcp', 'get', 'modem'];
    const OURS = { type: 'http', url: 'https://mcp.modem.dev/mcp' };

    /** IO with a `claude` binary that edits `~/.claude.json` as the real one does, starting from `config`. */
    function createClaudeIo(config?: CliProtocolObject) {
        return createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: config === undefined ? {} : { [FAKE_CLAUDE_CONFIG_PATH]: JSON.stringify(config) },
            runCommand: runFakeClaude,
        });
    }
    const ranArgv = (io: TestCliIo): string[][] => io.commands.map((call) => [call.command, ...call.args]);
    const readConfig = (io: TestCliIo): string => io.files.get(FAKE_CLAUDE_CONFIG_PATH) ?? '';

    it('runs `claude mcp add` with the HTTP transport at user scope, then confirms it in the file', async () => {
        const io = createClaudeIo({ numStartups: 4 });

        const report = await installMcpHost(io, 'claude', 'user', MCP_URL);

        expect(report).toMatchObject({
            host: 'claude',
            scope: 'user',
            state: 'installed',
            changed: true,
            ran_argv: ADD_ARGV,
            path: FAKE_CLAUDE_CONFIG_PATH,
        });
        expect(ranArgv(io)).toEqual([ADD_ARGV]);
        expect(JSON.parse(readConfig(io))).toEqual({ numStartups: 4, mcpServers: { modem: OURS } });
        expect(JSON.stringify(ranArgv(io))).not.toMatch(/header|Authorization|Bearer/iu);
    });

    it("never writes Claude Code's file itself, and never runs `claude mcp get`", async () => {
        const original = JSON.stringify({ numStartups: 4, mcpServers: { modem: OURS } });
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, files: { [FAKE_CLAUDE_CONFIG_PATH]: original } });

        expect(await inspectMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'installed', changed: false });
        expect(await installMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'installed', changed: false });

        // No binary was scripted: reading state needs none, and an installed entry needs no command.
        expect(io.commands).toEqual([]);
        expect(readConfig(io)).toBe(original);
    });

    it('reads user scope only: a server Claude holds for one project neither hides nor stands in for it', async () => {
        const localOnly = { projects: { '/workspace': { mcpServers: { modem: { type: 'stdio', command: 'npx', args: ['x'] } } } } };
        const both = { ...localOnly, mcpServers: { modem: OURS } };

        expect(await inspectMcpHost(createClaudeIo(localOnly), 'claude', 'user', MCP_URL)).toMatchObject({ state: 'absent' });
        expect(await inspectMcpHost(createClaudeIo(both), 'claude', 'user', MCP_URL)).toMatchObject({ state: 'installed' });
        const io = createClaudeIo(both);
        expect(await installMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'installed', changed: false });
        expect(io.commands).toEqual([]);
    });

    it('replaces a user-scope entry that points at another Modem URL', async () => {
        const io = createClaudeIo({
            mcpServers: { modem: { type: 'http', url: 'http://localhost:8787/mcp' }, sentry: { type: 'http', url: 'https://s' } },
        });

        expect(await inspectMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'different_url' });
        const report = await installMcpHost(io, 'claude', 'user', MCP_URL);

        expect(report).toMatchObject({ state: 'installed', changed: true, ran_argv: ADD_ARGV });
        expect(ranArgv(io)).toEqual([REMOVE_ARGV, ADD_ARGV]);
        expect(JSON.parse(readConfig(io))).toEqual({ mcpServers: { sentry: { type: 'http', url: 'https://s' }, modem: OURS } });
    });

    it.each([
        ['a stdio server', { type: 'stdio', command: 'npx', args: ['modem-mcp'], env: {} }],
        ['an HTTP server with headers', { ...OURS, headers: { Authorization: 'Bearer person-chosen' } }],
    ])('refuses %s named "modem" it did not add, and runs nothing', async (_label, entry) => {
        const original = { mcpServers: { modem: entry } };
        const io = createClaudeIo(original);

        expect(await inspectMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'conflict' });
        await expect(installMcpHost(io, 'claude', 'user', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_CONFIG_CONFLICT',
            exitCode: 3,
            safeDetails: { path: FAKE_CLAUDE_CONFIG_PATH },
        });
        await expect(uninstallMcpHost(io, 'claude', 'user', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_CONFIG_CONFLICT' });
        expect(io.commands).toEqual([]);
        expect(JSON.parse(readConfig(io))).toEqual(original);
    });

    it('uninstalls with `claude mcp remove` only when the user-scope entry is there', async () => {
        const present = createClaudeIo({ mcpServers: { modem: OURS } });
        const absent = createClaudeIo({ numStartups: 1 });

        expect(await uninstallMcpHost(present, 'claude', 'user', MCP_URL)).toMatchObject({
            state: 'absent',
            changed: true,
            ran_argv: REMOVE_ARGV,
        });
        expect(JSON.parse(readConfig(present))).toEqual({ mcpServers: {} });
        expect(await uninstallMcpHost(absent, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'absent', changed: false });
        expect(absent.commands).toEqual([]);
    });

    it('reads the file from CLAUDE_CONFIG_DIR when that is set', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME, CLAUDE_CONFIG_DIR: '/elsewhere/claude' },
            files: { '/elsewhere/claude/.claude.json': JSON.stringify({ mcpServers: { modem: OURS } }) },
        });

        expect(await inspectMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({
            state: 'installed',
            path: '/elsewhere/claude/.claude.json',
        });
    });

    it('reads a configuration far larger than the limit for files it rewrites', async () => {
        const history = 'x'.repeat(3 * 1024 * 1024);

        expect(await inspectMcpHost(createClaudeIo({ history, mcpServers: { modem: OURS } }), 'claude', 'user', MCP_URL)).toMatchObject({
            state: 'installed',
        });
    });

    it('reports a change the file does not confirm as unconfirmed, never as done', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, runCommand: () => ({ code: 0, stdout: 'Added', stderr: '' }) });

        const report = await installMcpHost(io, 'claude', 'user', MCP_URL);

        expect(report).toMatchObject({ state: 'unconfirmed', changed: false, ran_argv: ADD_ARGV, manual_argv: GET_ARGV });
        expect(report.note).toContain('does not show the change');

        const stillThere = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [FAKE_CLAUDE_CONFIG_PATH]: JSON.stringify({ mcpServers: { modem: OURS } }) },
            runCommand: () => ({ code: 0, stdout: 'Removed', stderr: '' }),
        });
        expect(await uninstallMcpHost(stillThere, 'claude', 'user', MCP_URL)).toMatchObject({
            state: 'unconfirmed',
            changed: false,
            ran_argv: REMOVE_ARGV,
            manual_argv: GET_ARGV,
        });
    });

    it.each([
        ['is not JSON', '{"mcpServers": '],
        ['is not an object', '[1, 2]'],
        ['holds `mcpServers` in an unexpected shape', '{"mcpServers": ["modem"]}'],
    ])('hands over the command, changing and guessing nothing, when the file %s', async (_label, contents) => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [FAKE_CLAUDE_CONFIG_PATH]: contents },
            runCommand: runFakeClaude,
        });

        expect(await inspectMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'manual', manual_argv: GET_ARGV });
        expect(await installMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({
            state: 'manual',
            changed: false,
            manual_argv: ADD_ARGV,
        });
        expect(await uninstallMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'manual', manual_argv: REMOVE_ARGV });
        expect(io.commands).toEqual([]);
        expect(readConfig(io)).toBe(contents);
    });

    it('with print, runs nothing and returns the command to run', async () => {
        const io = createClaudeIo();

        const installed = await installMcpHost(io, 'claude', 'user', MCP_URL, { print: true });
        const removed = await uninstallMcpHost(io, 'claude', 'user', MCP_URL, { print: true });

        expect(installed).toMatchObject({ state: 'manual', changed: false, manual_argv: ADD_ARGV });
        expect(removed).toMatchObject({ state: 'manual', changed: false, manual_argv: REMOVE_ARGV });
        expect(io.commands).toEqual([]);
    });

    it('falls back to printing the command when the claude binary is not on PATH', async () => {
        const io = createIo({ [FAKE_CLAUDE_CONFIG_PATH]: '{"numStartups": 4}' });

        const report = await installMcpHost(io, 'claude', 'user', MCP_URL);

        expect(report).toMatchObject({ state: 'manual', changed: false, manual_argv: ADD_ARGV });
        expect(report.note).toContain('not found on PATH');
        expect(readConfig(io)).toBe('{"numStartups": 4}');
        // State is still known without the binary: it is a file read.
        expect(await inspectMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'absent' });
    });

    it("fails with Claude's own words when `claude mcp add` fails, and reports nothing as installed", async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            runCommand: () => ({ code: 1, stdout: '', stderr: 'Invalid scope\u001b[31m' }),
        });

        await expect(installMcpHost(io, 'claude', 'user', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_COMMAND_FAILED',
            exitCode: 1,
            message: expect.stringMatching(/^Claude Code did not complete `claude mcp add .*`: Invalid scope/u),
            safeDetails: { argv: ADD_ARGV },
        });
    });
});

describe('mcp host registration: Codex TOML', () => {
    it('appends a marked block and leaves the rest of the file byte-for-byte', async () => {
        const original = 'model = "gpt-5"\n\n[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n';
        const io = createIo({ [CODEX_USER]: original });

        await installMcpHost(io, 'codex', 'user', MCP_URL);

        const written = io.files.get(CODEX_USER) ?? '';
        expect(written.startsWith(original)).toBe(true);
        expect(written).toContain('[mcp_servers.modem]\nurl = "https://mcp.modem.dev/mcp"\n');
        expect(await inspectMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state: 'installed' });
    });

    it('uninstall restores the original file', async () => {
        const original = 'model = "gpt-5"\n';
        const io = createIo({ [CODEX_USER]: original });
        await installMcpHost(io, 'codex', 'user', MCP_URL);

        await uninstallMcpHost(io, 'codex', 'user', MCP_URL);

        expect(io.files.get(CODEX_USER)).toBe(original);
    });

    it('uninstall deletes a config.toml that held nothing but its block', async () => {
        const io = createIo();
        await installMcpHost(io, 'codex', 'user', MCP_URL);

        await uninstallMcpHost(io, 'codex', 'user', MCP_URL);

        expect(io.files.has(CODEX_USER)).toBe(false);
        expect(await inspectMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state: 'absent' });
    });

    it('replaces its own block rather than adding a second one', async () => {
        const io = createIo();
        await installMcpHost(io, 'codex', 'user', new URL('http://localhost:8787/mcp'));

        await installMcpHost(io, 'codex', 'user', MCP_URL);

        const written = io.files.get(CODEX_USER) ?? '';
        expect(written.match(/\[mcp_servers\.modem\]/gu)).toHaveLength(1);
        expect(written).not.toContain('localhost');
    });

    it('refuses when the person already has their own [mcp_servers.modem] table', async () => {
        const original = '[mcp_servers.modem]\ncommand = "modem-proxy"\n';
        const io = createIo({ [CODEX_USER]: original });

        await expect(installMcpHost(io, 'codex', 'user', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_CONFIG_CONFLICT' });
        expect(io.files.get(CODEX_USER)).toBe(original);
    });

    it('has no project scope', async () => {
        await expect(installMcpHost(createIo(), 'codex', 'project', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_SCOPE_UNSUPPORTED',
        });
    });
});

describe('mcp host registration: safety', () => {
    it('never writes a credential, whatever is in the environment', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'modem_secret_key_value' } });

        await installMcpHost(io, 'claude', 'project', MCP_URL);
        await installMcpHost(io, 'cursor', 'user', MCP_URL);
        await installMcpHost(io, 'codex', 'user', MCP_URL);

        expect([...io.files.values()].join('\n')).not.toContain('modem_secret_key_value');
    });

    it('refuses a configuration path that is a link', async () => {
        const io = createIo();
        io.links.set(CURSOR_USER, '/elsewhere/mcp.json');

        await expect(installMcpHost(io, 'cursor', 'user', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_CONFIG_UNREADABLE' });
    });

    it('needs HOME for a user-scoped file', async () => {
        const io = createTestCliIo();

        await expect(installMcpHost(io, 'cursor', 'user', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_HOME_REQUIRED' });
    });
});
