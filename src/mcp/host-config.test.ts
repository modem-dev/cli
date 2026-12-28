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
            ran_argv: [ADD_ARGV],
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

        expect(report).toMatchObject({ state: 'installed', changed: true, ran_argv: [REMOVE_ARGV, ADD_ARGV] });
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
            ran_argv: [REMOVE_ARGV],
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

        expect(report).toMatchObject({ state: 'unconfirmed', changed: false, ran_argv: [ADD_ARGV], manual_argv: GET_ARGV });
        expect(report.note).toContain('does not show the change');

        const stillThere = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [FAKE_CLAUDE_CONFIG_PATH]: JSON.stringify({ mcpServers: { modem: OURS } }) },
            runCommand: () => ({ code: 0, stdout: 'Removed', stderr: '' }),
        });
        expect(await uninstallMcpHost(stillThere, 'claude', 'user', MCP_URL)).toMatchObject({
            state: 'unconfirmed',
            changed: false,
            ran_argv: [REMOVE_ARGV],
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

    it.each([
        ['fails', { code: 1, stdout: '', stderr: 'policy forbids it' }],
        ['cannot be started', undefined],
    ])('says the previous entry is gone, and how to restore it, when `add` %s after `remove`', async (_label, outcome) => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: {
                [FAKE_CLAUDE_CONFIG_PATH]: JSON.stringify({ mcpServers: { modem: { type: 'http', url: 'https://old.test/mcp?a=1&b=2' } } }),
            },
            runCommand: (call, files) => (call.args[1] === 'add' ? outcome : runFakeClaude(call, files)),
        });

        await expect(installMcpHost(io, 'claude', 'user', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_COMMAND_FAILED',
            exitCode: 1,
            message: expect.stringMatching(
                /previous entry was removed.*claude mcp add --transport http --scope user modem 'https:\/\/old\.test\/mcp\?a=1&b=2'/u,
            ),
            safeDetails: {
                argv: ADD_ARGV,
                ran_argv: [REMOVE_ARGV, ADD_ARGV],
                restore_argv: [...ADD_ARGV.slice(0, -1), 'https://old.test/mcp?a=1&b=2'],
            },
        });
        expect(ranArgv(io)).toEqual([REMOVE_ARGV, ADD_ARGV]);
    });

    it('does not claim the previous entry is gone when the file still shows it', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [FAKE_CLAUDE_CONFIG_PATH]: JSON.stringify({ mcpServers: { modem: { type: 'http', url: 'https://old.test/mcp' } } }) },
            runCommand: (call) => ({ code: call.args[1] === 'add' ? 1 : 0, stdout: '', stderr: 'already exists' }),
        });

        await expect(installMcpHost(io, 'claude', 'user', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_COMMAND_FAILED',
            message: expect.not.stringContaining('was removed'),
        });
    });

    it('replaces an entry with no type, which Claude Code refuses to load', async () => {
        const io = createClaudeIo({ mcpServers: { modem: { url: MCP_URL.toString() } } });

        expect(await inspectMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'incomplete' });
        expect(await installMcpHost(io, 'claude', 'user', MCP_URL)).toMatchObject({ state: 'installed', changed: true });
        expect(JSON.parse(readConfig(io))).toEqual({ mcpServers: { modem: OURS } });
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
            safeDetails: { argv: ADD_ARGV, ran_argv: [ADD_ARGV] },
        });
    });
});

describe('mcp host registration: Codex TOML', () => {
    const OTHER_URL = new URL('https://mcp.example.test/mcp');
    const TABLE = '[mcp_servers.modem]\nurl = "https://mcp.modem.dev/mcp"\n';
    const LINEAR = '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n';

    it('appends its table and leaves the rest of the file byte-for-byte', async () => {
        const original = `model = "gpt-5"\n\n${LINEAR}`;
        const io = createIo({ [CODEX_USER]: original });

        await installMcpHost(io, 'codex', 'user', MCP_URL);

        expect(io.files.get(CODEX_USER)).toBe(`${original}\n${TABLE}`);
        expect(await inspectMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state: 'installed' });
    });

    it.each([
        ['ordinary', 'model = "gpt-5"\n'],
        ['commented', '# mine\nmodel = "gpt-5" # why\n\n[projects."/a"] # trust\ntrust_level = "trusted"\n\n# the end\n'],
        ['CRLF', 'model = "gpt-5"\r\n\r\n[tui]\r\ntheme = "x"\r\n'],
        ['unterminated', 'model = "gpt-5"'],
        ['CRLF unterminated', '[tui]\r\ntheme = "x"'],
        ['blank-ended', 'model = "gpt-5"\n\n\n'],
        ['large-integer', 'big = 9223372036854775807\nwhen = 2026-01-02T03:04:05Z\n'],
    ])('install, install again, another URL and uninstall give back the %s file exactly', async (_label, original) => {
        const io = createIo({ [CODEX_USER]: original });

        expect(await installMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ changed: true });
        const written = io.files.get(CODEX_USER) ?? '';
        expect(written.startsWith(original)).toBe(true);
        expect(written.replaceAll('\r\n', '').includes('\n')).toBe(!original.includes('\r\n'));
        expect(await installMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state: 'installed', changed: false });
        expect(io.files.get(CODEX_USER)).toBe(written);
        await installMcpHost(io, 'codex', 'user', OTHER_URL);
        expect(io.files.get(CODEX_USER)).toBe(written.replace(MCP_URL.toString(), OTHER_URL.toString()));

        await uninstallMcpHost(io, 'codex', 'user', MCP_URL);
        expect(io.files.get(CODEX_USER)).toBe(original);
    });

    it.each(['uninstall', 'another URL'])('keeps a table Codex added after ours, through %s', async (change) => {
        const io = createIo({ [CODEX_USER]: 'model = "gpt-5"\n' });
        await installMcpHost(io, 'codex', 'user', MCP_URL);
        // Codex inserts a new table after the last one, before any comment that ends the file.
        const text = io.files.get(CODEX_USER) ?? '';
        const lastKey = 'url = "https://mcp.modem.dev/mcp"\n';
        const at = text.indexOf(lastKey) + lastKey.length;
        io.files.set(CODEX_USER, `${text.slice(0, at)}\n${LINEAR}${text.slice(at)}`);

        if (change === 'uninstall') await uninstallMcpHost(io, 'codex', 'user', MCP_URL);
        else await installMcpHost(io, 'codex', 'user', OTHER_URL);

        expect(io.files.get(CODEX_USER)).toContain(LINEAR);
        expect(io.files.get(CODEX_USER)).toContain('model = "gpt-5"');
        expect(io.files.get(CODEX_USER)).not.toContain('mcp.modem.dev');
    });

    describe('a file that brackets the table with marker comments', () => {
        const START = '# >>> modem mcp server (managed by `modem mcp install`; remove with `modem mcp uninstall`) >>>\n';
        const END = '# <<< modem mcp server <<<\n';
        const marked = `model = "gpt-5"\n\n${START}${TABLE}\n${LINEAR}\n[projects."/a"]\ntrust_level = "trusted"\n${END}`;
        const others = `${LINEAR}\n[projects."/a"]\ntrust_level = "trusted"\n`;

        it('loses only the table and the markers on uninstall', async () => {
            const io = createIo({ [CODEX_USER]: marked });

            await uninstallMcpHost(io, 'codex', 'user', MCP_URL);

            expect(io.files.get(CODEX_USER)).toBe(`model = "gpt-5"\n\n${others}`);
        });

        it('loses the markers on install, whether or not the URL changes', async () => {
            for (const url of [MCP_URL, OTHER_URL]) {
                const io = createIo({ [CODEX_USER]: marked });

                expect(await inspectMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state: 'installed' });
                expect(await installMcpHost(io, 'codex', 'user', url)).toMatchObject({ state: 'installed', changed: true });

                const table = TABLE.replace(MCP_URL.toString(), url.toString());
                expect(io.files.get(CODEX_USER)).toBe(`model = "gpt-5"\n\n${table}\n${others}`);
            }
        });
    });

    it('uninstall deletes a config.toml that held nothing but its table', async () => {
        const io = createIo();
        await installMcpHost(io, 'codex', 'user', MCP_URL);

        await uninstallMcpHost(io, 'codex', 'user', MCP_URL);

        expect(io.files.has(CODEX_USER)).toBe(false);
        expect(await inspectMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state: 'absent' });
    });

    it.each([
        [
            'an inline server list without it',
            'mcp_servers = { linear = { url = "https://l" } }\n',
            'absent',
            'CLI_MCP_HOST_CONFIG_UNSUPPORTED',
        ],
        ['an inline entry', '[mcp_servers]\nmodem = { url = "https://l" }\n', 'conflict', 'CLI_MCP_HOST_CONFIG_CONFLICT'],
        ['a dotted key', 'mcp_servers.modem.url = "https://l"\n', 'conflict', 'CLI_MCP_HOST_CONFIG_CONFLICT'],
        ['a quoted header', '["mcp_servers".modem]\nurl = "https://l"\n', 'conflict', 'CLI_MCP_HOST_CONFIG_CONFLICT'],
        ['a command', '[mcp_servers.modem]\ncommand = "modem-proxy"\n', 'conflict', 'CLI_MCP_HOST_CONFIG_CONFLICT'],
        ['a key beside the URL', `${TABLE}enabled = false\n`, 'conflict', 'CLI_MCP_HOST_CONFIG_CONFLICT'],
        ['a table below it', `${TABLE}\n[mcp_servers.modem.http_headers]\nA = "b"\n`, 'conflict', 'CLI_MCP_HOST_CONFIG_CONFLICT'],
        ['a syntax error', 'model = \n', 'unreadable', 'CLI_MCP_HOST_CONFIG_UNREADABLE'],
        ['a server list that is no table', 'mcp_servers = 3\n', 'unreadable', 'CLI_MCP_HOST_CONFIG_UNREADABLE'],
    ])('refuses %s and leaves the file as it was', async (_label, original, state, code) => {
        const io = createIo({ [CODEX_USER]: original });

        expect(await inspectMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state });
        await expect(installMcpHost(io, 'codex', 'user', MCP_URL)).rejects.toMatchObject({ code, exitCode: 3 });
        expect(io.files.get(CODEX_USER)).toBe(original);
    });

    it.each([
        ['a command', '[mcp_servers.modem]\ncommand = "modem-proxy"\n', 'CLI_MCP_HOST_CONFIG_CONFLICT'],
        ['a syntax error', 'model = \n', 'CLI_MCP_HOST_CONFIG_UNREADABLE'],
    ])('uninstall refuses %s and leaves the file as it was', async (_label, original, code) => {
        const io = createIo({ [CODEX_USER]: original });

        await expect(uninstallMcpHost(io, 'codex', 'user', MCP_URL)).rejects.toMatchObject({ code, exitCode: 3 });
        expect(io.files.get(CODEX_USER)).toBe(original);
    });

    it('is not misled by its own table quoted inside a string', async () => {
        const original = `notes = """\n${TABLE}"""\n`;
        const io = createIo({ [CODEX_USER]: original });

        expect(await inspectMcpHost(io, 'codex', 'user', MCP_URL)).toMatchObject({ state: 'absent' });
        await installMcpHost(io, 'codex', 'user', MCP_URL);
        await uninstallMcpHost(io, 'codex', 'user', MCP_URL);

        expect(io.files.get(CODEX_USER)).toBe(original);
    });

    it('edits the file in CODEX_HOME when that is set', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME, CODEX_HOME: '/elsewhere/codex' } });

        const report = await installMcpHost(io, 'codex', 'user', MCP_URL);

        expect(report.path).toBe('/elsewhere/codex/config.toml');
        expect([...io.files.keys()]).toEqual(['/elsewhere/codex/config.toml']);
    });

    it('has no project scope, and says only what this CLI does', async () => {
        await expect(installMcpHost(createIo(), 'codex', 'project', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_SCOPE_UNSUPPORTED',
            message: expect.stringContaining('This CLI installs the Codex entry at user scope only'),
        });
    });
});

describe('mcp host registration: JSON files keep their form', () => {
    it.each([
        ['tabs', '{\n\t"theme": "dark",\n\t"mcpServers": {\n\t\t"other": {\n\t\t\t"command": "x"\n\t\t}\n\t}\n}\n'],
        ['numbers JavaScript cannot hold', '{\n  "a": 1.0,\n  "b": 12345678901234567890,\n  "mcpServers": {\n    "o": {}\n  }\n}\n'],
        ['no final newline', '{\n    "mcpServers": {\n        "o": { "args": ["a", "b"] }\n    }\n}'],
        ['CRLF', '{\r\n  "mcpServers": {\r\n    "o": {}\r\n  }\r\n}\r\n'],
        ['one line', '{"mcpServers":{"o":{"url":"https://o"}},"z":[1,{"mcpServers":{}}]}'],
        ['escapes and braces in strings', '{"a\\"}{":"\\u00e9 ]}{[","mcpServers":{"o":{"k":"}"}}}'],
        ['an empty server list', '{"x":1,"mcpServers":{}}'],
        ['an empty server list on its own line', '{\n  "x": 1,\n  "mcpServers": {}\n}\n'],
    ])('%s: another URL and uninstall change nothing else', async (_label, original) => {
        const io = createIo({ [CURSOR_USER]: original });

        await installMcpHost(io, 'cursor', 'user', new URL('https://mcp.example.test/mcp'));
        await installMcpHost(io, 'cursor', 'user', MCP_URL);
        const written = io.files.get(CURSOR_USER) ?? '';
        expect(JSON.parse(written)).toMatchObject({ mcpServers: { modem: { url: MCP_URL.toString() } } });
        // Written the way the rest of the file is: on one line, or with its line endings.
        expect(written.includes('\n')).toBe(original.includes('\n'));
        expect(written.replaceAll('\r\n', '').includes('\n')).toBe(original.replaceAll('\r\n', '').includes('\n'));
        await uninstallMcpHost(io, 'cursor', 'user', MCP_URL);

        expect(io.files.get(CURSOR_USER)).toBe(original);
    });

    it('adds a server list in the style of a file that has none', async () => {
        const io = createIo({ [CURSOR_USER]: '{\n\t"n": 1.0\n}\n' });

        await installMcpHost(io, 'cursor', 'user', MCP_URL);

        expect(io.files.get(CURSOR_USER)).toBe(
            '{\n\t"n": 1.0,\n\t"mcpServers": {\n\t\t"modem": {\n\t\t\t"url": "https://mcp.modem.dev/mcp"\n\t\t}\n\t}\n}\n',
        );
    });

    it('removes its entry from before another one', async () => {
        const io = createIo({ [CURSOR_USER]: '{"mcpServers": {"modem": {"url": "https://mcp.modem.dev/mcp"}, "o": {}}}' });

        await uninstallMcpHost(io, 'cursor', 'user', MCP_URL);

        expect(io.files.get(CURSOR_USER)).toBe('{"mcpServers": {"o": {}}}');
    });

    it('refuses a file that names the entry twice, where one edit would leave the other', async () => {
        const original = '{"mcpServers":{"modem":{"url":"https://a"},"modem":{"url":"https://b"}}}';
        const io = createIo({ [CURSOR_USER]: original });

        await expect(uninstallMcpHost(io, 'cursor', 'user', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_CONFIG_UNSUPPORTED',
            exitCode: 3,
        });
        expect(io.files.get(CURSOR_USER)).toBe(original);
    });

    it('repairs a Claude Code entry with no type, which Claude Code refuses to load', async () => {
        const io = createIo({ [CLAUDE_PROJECT]: '{"mcpServers":{"modem":{"url":"https://mcp.modem.dev/mcp"}}}' });

        const before = await inspectMcpHost(io, 'claude', 'project', MCP_URL);
        const report = await installMcpHost(io, 'claude', 'project', MCP_URL);

        expect(before.state).toBe('incomplete');
        expect(before.note).toContain('"type"');
        expect(report).toMatchObject({ state: 'installed', changed: true });
        expect(io.files.get(CLAUDE_PROJECT)).toBe('{"mcpServers":{"modem":{"type":"http","url":"https://mcp.modem.dev/mcp"}}}');
    });
});

describe('mcp host registration: a file that changes while it is being edited', () => {
    /** IO on which the host writes `concurrent` once this CLI has read the file and written its temporary copy. */
    function createRacingIo(file: string, original: string, concurrent: string): TestCliIo {
        const io = createIo({ [file]: original });
        return {
            ...io,
            createExclusiveFile: async (...args) => {
                io.files.set(file, concurrent);
                return io.createExclusiveFile(...args);
            },
            writeFile: async (...args) => {
                io.files.set(file, concurrent);
                return io.writeFile(...args);
            },
        };
    }

    it('keeps the other write and says to try again', async () => {
        const io = createRacingIo(CURSOR_USER, '{}', '{"mcpServers":{"linear":{"url":"https://l"}}}');

        await expect(installMcpHost(io, 'cursor', 'user', MCP_URL)).rejects.toMatchObject({
            code: 'CLI_MCP_HOST_CONFIG_CHANGED',
            exitCode: 1,
            retryable: true,
        });

        expect([...io.files]).toEqual([[CURSOR_USER, '{"mcpServers":{"linear":{"url":"https://l"}}}']]);
    });

    it('does not delete a file that gained something after it was read', async () => {
        const io = createIo();
        await installMcpHost(io, 'codex', 'user', MCP_URL);
        const gained = `${io.files.get(CODEX_USER) ?? ''}\n[projects."/a"]\ntrust_level = "trusted"\n`;
        let reads = 0;
        const racing: TestCliIo = {
            ...io,
            readFile: async (...args) => {
                reads += 1;
                if (reads === 2) io.files.set(CODEX_USER, gained);
                return io.readFile(...args);
            },
        };

        await expect(uninstallMcpHost(racing, 'codex', 'user', MCP_URL)).rejects.toMatchObject({ code: 'CLI_MCP_HOST_CONFIG_CHANGED' });
        expect(io.files.get(CODEX_USER)).toBe(gained);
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

    it('finds user-scoped files in the account home directory when HOME is unset', async () => {
        const io = createTestCliIo({ accountHome: '/accounts/ada' });

        expect(await installMcpHost(io, 'cursor', 'user', MCP_URL)).toMatchObject({ path: '/accounts/ada/.cursor/mcp.json' });
        expect(await inspectMcpHost(io, 'cursor', 'user', MCP_URL)).toMatchObject({ state: 'installed' });
    });

    it('needs a home directory for a user-scoped file only', async () => {
        const io = createTestCliIo();

        await expect(installMcpHost(io, 'cursor', 'user', MCP_URL)).rejects.toMatchObject({ code: 'CLI_HOME_REQUIRED', exitCode: 3 });
    });
});
