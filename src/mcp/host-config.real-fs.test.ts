import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CliIo } from '../core/cli-io.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { inspectMcpHost, installMcpHost, uninstallMcpHost } from './host-config.ts';

const MCP_URL = new URL('https://mcp.modem.dev/mcp');
const OTHER_URL = new URL('https://mcp.example.test/mcp');
const isWindows = process.platform === 'win32';
/** Root reads through any mode, and Windows has none. */
const canBeDenied = !isWindows && process.getuid?.() !== 0;

// Modes, links and unreadable paths exist only on a real filesystem. HOME and the project are temporary.
describe('mcp host registration on a real filesystem', () => {
    const processIo = createProcessCliIo(() => undefined);
    let root = '';
    let home = '';
    let project = '';
    let io: CliIo = processIo;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(path.join(tmpdir(), 'modem-host-config-')));
        home = path.join(root, 'home');
        project = path.join(root, 'project');
        await mkdir(home);
        await mkdir(project);
        io = { ...processIo, env: { HOME: home }, cwd: () => project };
    });
    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const modeOf = async (file: string): Promise<number> => (await stat(file)).mode & 0o777;

    describe.skipIf(isWindows)('file modes', () => {
        it.each([0o600, 0o444, 0o664])('keeps an existing file at mode %o through install and uninstall', async (mode) => {
            const file = path.join(home, '.codex', 'config.toml');
            await mkdir(path.dirname(file));
            await writeFile(file, 'model = "o"\n');
            await chmod(file, mode);

            await installMcpHost(io, 'codex', 'user', MCP_URL);
            expect(await modeOf(file)).toBe(mode);
            await uninstallMcpHost(io, 'codex', 'user', MCP_URL);
            expect(await modeOf(file)).toBe(mode);
            expect(await readFile(file, 'utf8')).toBe('model = "o"\n');
        });

        it('creates a user-scope file private and a project-scope file as an editor would', async () => {
            await installMcpHost(io, 'cursor', 'user', MCP_URL);
            await installMcpHost(io, 'claude', 'project', MCP_URL);
            await writeFile(path.join(project, 'by-an-editor'), '');

            expect(await modeOf(path.join(home, '.cursor', 'mcp.json'))).toBe(0o600);
            expect(await modeOf(path.join(project, '.mcp.json'))).toBe(await modeOf(path.join(project, 'by-an-editor')));
        });
    });

    describe('links', () => {
        it('never writes through a link planted where a temporary file might go', async () => {
            const outside = path.join(root, 'outside');
            await writeFile(outside, 'precious');
            await symlink(outside, path.join(project, '.mcp.json.modem-tmp'));

            await installMcpHost(io, 'claude', 'project', MCP_URL);

            expect(await readFile(outside, 'utf8')).toBe('precious');
            expect(JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8'))).toMatchObject({ mcpServers: { modem: {} } });
            expect((await readdir(project)).sort()).toEqual(['.mcp.json', '.mcp.json.modem-tmp']);
        });

        it('refuses a project whose .cursor directory is a link, and reports it', async () => {
            const outside = path.join(root, 'outside');
            await mkdir(outside);
            await symlink(outside, path.join(project, '.cursor'), isWindows ? 'junction' : 'dir');

            await expect(installMcpHost(io, 'cursor', 'project', MCP_URL)).rejects.toMatchObject({
                code: 'CLI_MCP_HOST_CONFIG_UNREADABLE',
                exitCode: 3,
                message: expect.stringContaining('symbolic link'),
            });
            expect(await readdir(outside)).toEqual([]);
            expect(await inspectMcpHost(io, 'cursor', 'project', MCP_URL)).toMatchObject({ state: 'unreadable' });
        });

        it.each([
            ['exists', true],
            ['does not exist', false],
        ])('says a linked configuration is a link whose target %s, and never what the target holds', async (phrase, create) => {
            const target = path.join(root, 'dotfiles.json');
            if (create) await writeFile(target, '{"secret":"hunter2"}');
            await mkdir(path.join(home, '.cursor'));
            await symlink(target, path.join(home, '.cursor', 'mcp.json'));

            const failure = installMcpHost(io, 'cursor', 'user', MCP_URL);

            await expect(failure).rejects.toMatchObject({
                code: 'CLI_MCP_HOST_CONFIG_UNREADABLE',
                message: expect.stringContaining(`is a symbolic link to ${target}, which ${phrase}`),
            });
            await expect(failure).rejects.not.toMatchObject({ message: expect.stringMatching(/parsed|hunter2/u) });
        });
    });

    describe('a path that cannot be read', () => {
        it('is a state with its reason when .cursor is a regular file, and a refusal on install', async () => {
            await writeFile(path.join(project, '.cursor'), 'not a directory');

            const report = await inspectMcpHost(io, 'cursor', 'project', MCP_URL);

            expect(report.state).toBe('unreadable');
            expect(report.note).toContain('ENOTDIR');
            await expect(installMcpHost(io, 'cursor', 'project', MCP_URL)).rejects.toMatchObject({
                code: 'CLI_MCP_HOST_CONFIG_UNREADABLE',
                exitCode: 3,
            });
        });

        it('is refused when it holds bytes that are not UTF-8, which rewriting would replace', async () => {
            const file = path.join(home, '.cursor', 'mcp.json');
            const contents = Buffer.concat([Buffer.from('{"theme":"'), Buffer.from([0xe9]), Buffer.from('"}')]);
            await mkdir(path.dirname(file));
            await writeFile(file, contents);

            await expect(installMcpHost(io, 'cursor', 'user', MCP_URL)).rejects.toMatchObject({
                code: 'CLI_MCP_HOST_CONFIG_UNREADABLE',
                message: expect.stringContaining('UTF-8'),
            });
            expect(await readFile(file)).toEqual(contents);
        });
    });

    describe.skipIf(!canBeDenied)('a directory that cannot be entered', () => {
        it('is a state with its reason when ~/.codex cannot be entered', async () => {
            const directory = path.join(home, '.codex');
            await mkdir(directory);
            await writeFile(path.join(directory, 'config.toml'), '');
            await chmod(directory, 0o000);
            const report = await inspectMcpHost(io, 'codex', 'user', MCP_URL);
            await chmod(directory, 0o700);

            expect(report).toMatchObject({ state: 'unreadable', note: expect.stringContaining('EACCES') });
        });
    });

    it('round-trips every host file through install, another URL and uninstall', async () => {
        for (const [host, scope] of [
            ['claude', 'project'],
            ['cursor', 'project'],
            ['cursor', 'user'],
            ['codex', 'user'],
        ] as const) {
            await installMcpHost(io, host, scope, OTHER_URL);
            await installMcpHost(io, host, scope, MCP_URL);
            const report = await inspectMcpHost(io, host, scope, MCP_URL);
            await uninstallMcpHost(io, host, scope, MCP_URL);

            expect(report.state).toBe('installed');
            await expect(stat(report.path ?? '')).rejects.toMatchObject({ code: 'ENOENT' });
        }
    });
});
