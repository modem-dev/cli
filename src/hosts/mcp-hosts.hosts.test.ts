import { readFile, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { assertThrowawayHome, createHostWorld, detectToolVersion, type HostWorld } from './host-world.ts';

/**
 * Conformance with the real coding-agent CLIs: what `modem mcp install` writes is what each real tool reads,
 * and what the real tool writes is what `modem mcp status` reads.
 *
 * Nothing here signs in, calls a model or reaches a real Modem: the registered URL is a local server that
 * answers 404. Every process runs with a throwaway HOME and project directory.
 */

const claudeVersion = detectToolVersion('claude');
const codexVersion = detectToolVersion('codex');
const cursorVersion = detectToolVersion('cursor-agent');
const describeTool = (name: string, binary: string, version: string | undefined): string =>
    version === undefined ? `${name}: SKIPPED, \`${binary}\` is not on PATH` : `${name} (${binary} ${version})`;

const claudeConfigSchema = z.object({ mcpServers: z.record(z.string(), z.json()).optional() });
const codexServersSchema = z.array(z.object({ name: z.string(), transport: z.object({ type: z.string(), url: z.string().optional() }) }));

let world: HostWorld;
beforeEach(async () => {
    world = await createHostWorld();
});
afterEach(async () => {
    await world.close();
});

describe('hosts this run must cover', () => {
    // CI names the tools it installed in MODEM_HOSTS_REQUIRED, so a failed install fails the run instead of
    // quietly skipping that host. Locally nothing is required: whatever is on PATH is tested.
    const required = (process.env.MODEM_HOSTS_REQUIRED ?? '').split(',').filter((name) => name !== '');
    const detected = { claude: claudeVersion, codex: codexVersion, 'cursor-agent': cursorVersion };

    it(`finds every required host CLI (${required.join(', ') || 'none required'})`, () => {
        const missing = required.filter((name) => Object.entries(detected).find(([binary]) => binary === name)?.[1] === undefined);

        expect(missing).toEqual([]);
    });
});

describe('the throwaway HOME guard', () => {
    it('accepts a directory under the OS temporary directory and refuses a real home', () => {
        expect(() => {
            assertThrowawayHome(world.home);
        }).not.toThrow();
        expect(() => {
            assertThrowawayHome(homedir());
        }).toThrow(/Refusing to run host conformance tests/u);
        expect(world.home.startsWith(tmpdir()) || world.home.startsWith('/private')).toBe(true);
    });
});

describe.skipIf(claudeVersion === undefined)(describeTool('Claude Code', 'claude', claudeVersion), () => {
    const userEntry = async (): Promise<z.infer<ReturnType<typeof z.json>> | undefined> =>
        claudeConfigSchema.parse(JSON.parse(await readFile(path.join(world.home, '.claude.json'), 'utf8'))).mcpServers?.modem;
    const claude = (...args: string[]) => world.tool('claude', args);
    const install = () => world.modem('mcp', 'install', '--host', 'claude', '--scope', 'user');
    const status = () => world.modem('mcp', 'status', '--host', 'claude', '--scope', 'user');

    it('install: the real binary shows the entry, with our URL, and status says installed', async () => {
        const installed = await install();
        const shown = await claude('mcp', 'get', 'modem');

        expect(installed).toMatchObject({
            state: 'installed',
            changed: true,
            ran_argv: [['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 'modem', world.mcpUrl]],
        });
        expect(shown.code).toBe(0);
        expect(shown.output).toContain(world.mcpUrl);
        expect(await userEntry()).toEqual({ type: 'http', url: world.mcpUrl });
        expect(await status()).toMatchObject({ state: 'installed', changed: false });
        expect(await install()).toMatchObject({ state: 'installed', changed: false });
    });

    it('a local-scope "modem" entry neither hides the user-scope one nor blocks install', async () => {
        await install();
        const addedLocal = await claude('mcp', 'add', '--transport', 'http', '--scope', 'local', 'modem', world.otherUrl);
        const shown = await claude('mcp', 'get', 'modem');

        expect(addedLocal.code).toBe(0);
        // The real binary now describes the local entry only, which is why its text is not what we read.
        expect(shown.output).toContain(world.otherUrl);
        expect(await status()).toMatchObject({ state: 'installed', changed: false });
        expect(await install()).toMatchObject({ state: 'installed', changed: false });
        expect(await userEntry()).toEqual({ type: 'http', url: world.mcpUrl });
    });

    it('a local-scope entry alone leaves user scope absent, and install still adds it', async () => {
        await claude('mcp', 'add', '--transport', 'http', '--scope', 'local', 'modem', world.otherUrl);

        expect(await status()).toMatchObject({ state: 'absent' });
        expect(await install()).toMatchObject({ state: 'installed', changed: true });
        expect(await userEntry()).toEqual({ type: 'http', url: world.mcpUrl });
    });

    it.each([
        ['a stdio server', (): string[] => ['mcp', 'add', '--scope', 'user', 'modem', '--', 'echo', 'hello']],
        [
            'an HTTP server with a header',
            (): string[] => ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'modem', world.mcpUrl, '--header', 'X-Probe: 1'],
        ],
    ])('%s named "modem" is a conflict and is left untouched', async (_label, addArgs) => {
        expect((await claude(...addArgs())).code).toBe(0);
        const before = await userEntry();

        const refusedInstall = await world.modemResult('mcp', 'install', '--host', 'claude', '--scope', 'user');
        const refusedUninstall = await world.modemResult('mcp', 'uninstall', '--host', 'claude', '--scope', 'user');

        expect(before).toBeDefined();
        expect(await status()).toMatchObject({ state: 'conflict' });
        expect(refusedInstall).toMatchObject({ code: 3, errorCode: 'CLI_MCP_HOST_CONFIG_CONFLICT' });
        expect(refusedUninstall).toMatchObject({ code: 3, errorCode: 'CLI_MCP_HOST_CONFIG_CONFLICT' });
        expect(await userEntry()).toEqual(before);
    });

    it('an entry pointing at another URL is replaced', async () => {
        expect((await claude('mcp', 'add', '--transport', 'http', '--scope', 'user', 'modem', world.otherUrl)).code).toBe(0);

        expect(await status()).toMatchObject({ state: 'different_url' });
        expect(await install()).toMatchObject({ state: 'installed', changed: true });
        expect(await userEntry()).toEqual({ type: 'http', url: world.mcpUrl });
        expect((await claude('mcp', 'get', 'modem')).output).toContain(world.mcpUrl);
    });

    it('uninstall: the real binary no longer knows the server', async () => {
        await install();

        const removed = await world.modem('mcp', 'uninstall', '--host', 'claude', '--scope', 'user');
        const shown = await claude('mcp', 'get', 'modem');

        expect(removed).toMatchObject({
            state: 'absent',
            changed: true,
            ran_argv: [['claude', 'mcp', 'remove', '--scope', 'user', 'modem']],
        });
        expect(shown.code).toBe(1);
        expect(await status()).toMatchObject({ state: 'absent' });
        expect(await world.modem('mcp', 'uninstall', '--host', 'claude', '--scope', 'user')).toMatchObject({
            state: 'absent',
            changed: false,
        });
    });

    it('`modem status` reports the user-scope registration', async () => {
        await install();

        expect(await world.modem('status')).toMatchObject({ mcp: { hosts: [{ host: 'claude', scope: 'user' }] } });
    });
});

describe.skipIf(codexVersion === undefined)(describeTool('Codex', 'codex', codexVersion), () => {
    const listServers = async (): Promise<z.infer<typeof codexServersSchema>> => {
        const listed = await world.tool('codex', ['mcp', 'list', '--json']);
        expect(listed.code).toBe(0);
        return codexServersSchema.parse(JSON.parse(listed.stdout));
    };

    it('install: the real binary lists the entry as a streamable HTTP server with our URL', async () => {
        const installed = await world.modem('mcp', 'install', '--host', 'codex', '--scope', 'user');

        expect(installed).toMatchObject({ state: 'installed', changed: true, path: path.join(world.home, '.codex', 'config.toml') });
        expect(await listServers()).toEqual([{ name: 'modem', transport: { type: 'streamable_http', url: world.mcpUrl } }]);
        expect((await world.tool('codex', ['mcp', 'get', 'modem', '--json'])).code).toBe(0);
    });

    it('install beside existing configuration keeps it valid for the real binary', async () => {
        const configPath = path.join(world.home, '.codex', 'config.toml');
        expect((await world.tool('codex', ['mcp', 'add', 'echo', '--', 'echo', 'hello'])).code).toBe(0);
        const original = await readFile(configPath, 'utf8');

        await world.modem('mcp', 'install', '--host', 'codex', '--scope', 'user');
        const names = (await listServers()).map((server) => server.name).sort();
        await world.modem('mcp', 'uninstall', '--host', 'codex', '--scope', 'user');

        expect(names).toEqual(['echo', 'modem']);
        expect((await listServers()).map((server) => server.name)).toEqual(['echo']);
        expect((await readFile(configPath, 'utf8')).trim()).toBe(original.trim());
    });

    it('keeps a server the real binary adds after install, through uninstall', async () => {
        await world.modem('mcp', 'install', '--host', 'codex', '--scope', 'user');
        expect((await world.tool('codex', ['mcp', 'add', 'echo', '--', 'echo', 'hello'])).code).toBe(0);

        await world.modem('mcp', 'uninstall', '--host', 'codex', '--scope', 'user');

        expect((await listServers()).map((server) => server.name)).toEqual(['echo']);
    });

    it('reads what the real binary writes: its own URL-only "modem" entry is repointed like one of ours', async () => {
        expect((await world.tool('codex', ['mcp', 'add', 'modem', '--url', world.otherUrl])).code).toBe(0);

        expect(await world.modem('mcp', 'status', '--host', 'codex', '--scope', 'user')).toMatchObject({ state: 'different_url' });
        await world.modem('mcp', 'install', '--host', 'codex', '--scope', 'user');

        expect(await listServers()).toEqual([{ name: 'modem', transport: { type: 'streamable_http', url: world.mcpUrl } }]);
    });

    it('its own "modem" entry for a command is a conflict, left untouched', async () => {
        const configPath = path.join(world.home, '.codex', 'config.toml');
        expect((await world.tool('codex', ['mcp', 'add', 'modem', '--', 'echo', 'hello'])).code).toBe(0);
        const original = await readFile(configPath, 'utf8');

        const refused = await world.modemResult('mcp', 'install', '--host', 'codex', '--scope', 'user');

        expect(await world.modem('mcp', 'status', '--host', 'codex', '--scope', 'user')).toMatchObject({ state: 'conflict' });
        expect(refused).toMatchObject({ code: 3, errorCode: 'CLI_MCP_HOST_CONFIG_CONFLICT' });
        expect(await readFile(configPath, 'utf8')).toBe(original);
    });

    it('uninstall: the real binary no longer lists the server, and the file install created is gone', async () => {
        await world.modem('mcp', 'install', '--host', 'codex', '--scope', 'user');
        await world.modem('mcp', 'uninstall', '--host', 'codex', '--scope', 'user');

        await expect(stat(path.join(world.home, '.codex', 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await listServers()).toEqual([]);
        expect((await world.tool('codex', ['mcp', 'get', 'modem', '--json'])).code).not.toBe(0);
    });
});

describe.skipIf(cursorVersion === undefined)(describeTool('Cursor', 'cursor-agent', cursorVersion), () => {
    /**
     * `cursor-agent mcp list` shows nothing while signed out, so the check is `mcp list-tools <name>`: it
     * resolves the name in the configuration first ("not found in configuration" when it is not there) and
     * then contacts the server's URL, which the local server records.
     */
    const NOT_CONFIGURED = /not found in configuration/u;
    const listTools = () => world.tool('cursor-agent', ['mcp', 'list-tools', 'modem']);

    it.each(['user', 'project'])('install (%s scope): the real binary resolves the entry and contacts our URL', async (scope) => {
        expect((await listTools()).output).toMatch(NOT_CONFIGURED);

        await world.modem('mcp', 'install', '--host', 'cursor', '--scope', scope);
        const resolved = await listTools();

        expect(resolved.output).not.toMatch(NOT_CONFIGURED);
        expect(world.requests.some((request) => request.endsWith(' /mcp'))).toBe(true);
    });

    it('uninstall at project scope removes the .cursor/mcp.json it created, and the real binary finds nothing', async () => {
        await world.modem('mcp', 'install', '--host', 'cursor', '--scope', 'project');
        await world.modem('mcp', 'uninstall', '--host', 'cursor', '--scope', 'project');

        await expect(stat(path.join(world.project, '.cursor', 'mcp.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await listTools()).output).toMatch(NOT_CONFIGURED);
    });

    it('uninstall: the real binary no longer finds the server, and other servers stay', async () => {
        const configPath = path.join(world.home, '.cursor', 'mcp.json');
        await world.modem('mcp', 'install', '--host', 'cursor', '--scope', 'user');
        const withOther = {
            mcpServers: {
                ...z.object({ mcpServers: z.record(z.string(), z.json()) }).parse(JSON.parse(await readFile(configPath, 'utf8')))
                    .mcpServers,
                other: { url: world.otherUrl },
            },
        };
        await writeFile(configPath, JSON.stringify(withOther));

        await world.modem('mcp', 'uninstall', '--host', 'cursor', '--scope', 'user');

        expect((await listTools()).output).toMatch(NOT_CONFIGURED);
        expect((await world.tool('cursor-agent', ['mcp', 'list-tools', 'other'])).output).not.toMatch(NOT_CONFIGURED);
    });
});
