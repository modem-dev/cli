import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { createModemCliCommand } from './api-command.ts';
import { CliExit } from './cli-errors.ts';
import { createProcessCliIo, directoryLinkType } from './cli-output.ts';
import { createTestCliIo } from './test-cli-io.ts';

describe('modem skill', () => {
    it('prints the canonical package-owned skill path without auth or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createModemCliCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await command.parseAsync(['node', 'modem', 'skill', 'path']);

        expect(io.stdout.join('').trim()).toBe(path.resolve(import.meta.dirname, '../skills/modem-cli'));
        expect(fetchCalls).toBe(0);
    });

    it('links the whole bundled skill directory into project agent skills and is idempotent', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        const first = JSON.parse(io.stdout.join('')) as { installed: boolean; path: string; canonical_path: string };
        expect(first.installed).toBe(true);
        expect(first.path).toBe('/repo/.agents/skills/modem-cli');
        expect(io.links.get(first.path)).toBe(first.canonical_path);

        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({ installed: false, status: 'linked' });
    });

    it('reports project and user installation states as machine-readable JSON', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'status', '--json']);

        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            installations: {
                project: { path: '/repo/.agents/skills/modem-cli', status: 'missing' },
                user: { path: '/home/test/.agents/skills/modem-cli', status: 'missing' },
            },
            next_steps: [{ argv: ['modem', 'skill', 'install', '--scope', 'project', '--link'] }],
        });
    });

    it('refuses to replace an existing project path', async () => {
        const io = createTestCliIo({ cwd: '/repo', files: { '.agents/skills/modem-cli': 'unrelated' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await expect(command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link'])).rejects.toMatchObject({
            code: 'CLI_SKILL_INSTALL_CONFLICT',
        } satisfies Partial<CliExit>);
    });

    it('repoints a link left behind by a previous install so an upgraded CLI can repair itself', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        const installPath = '/repo/.agents/skills/modem-cli';
        const previousTarget = '/usr/local/lib/node_modules/@modem/cli-0.0.1/skills/modem-cli';
        io.links.set(installPath, previousTarget);
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'status', '--json']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            installations: { project: { path: installPath, status: 'stale_link' } },
        });

        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        const repaired = JSON.parse(io.stdout.join('')) as { installed: boolean; repaired: boolean; canonical_path: string };
        expect(repaired).toMatchObject({ installed: true, repaired: true, status: 'linked', previous_target: previousTarget });
        expect(io.links.get(installPath)).toBe(repaired.canonical_path);

        // A repaired link is now canonical, so the next run is the ordinary idempotent no-op.
        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({ installed: false, repaired: false, status: 'linked' });
    });

    it('discovers and installs the bundled skill for common agent hosts', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'status', '--json']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            hosts: {
                claude: {
                    project: { path: '/repo/.claude/skills/modem-cli', status: 'missing' },
                    user: { path: '/home/test/.claude/skills/modem-cli', status: 'missing' },
                },
                codex: {
                    project: { path: '/repo/.codex/skills/modem-cli', status: 'missing' },
                },
                cursor: {
                    project: { path: '/repo/.cursor/skills/modem-cli', status: 'missing' },
                },
                gemini: {
                    project: { path: '/repo/.gemini/skills/modem-cli', status: 'missing' },
                },
            },
        });

        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'user', '--host', 'claude', '--link']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            installed: true,
            host: 'claude',
            path: '/home/test/.claude/skills/modem-cli',
        });
    });

    it('refuses install and stale-link repair when a parent directory is a symlink', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-parent-link-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const realAgents = path.join(root, 'real-agents');
        const project = path.join(root, 'project');
        await mkdir(path.join(realAgents, 'skills'), { recursive: true });
        await mkdir(project, { recursive: true });
        await symlink(realAgents, path.join(project, '.agents'), directoryLinkType(process.platform));
        const installPath = path.join(project, '.agents', 'skills', 'modem-cli');
        const staleTarget = path.join(root, 'old-skill');
        await mkdir(staleTarget);
        await symlink(staleTarget, installPath, directoryLinkType(process.platform));

        const processIo = createProcessCliIo(() => undefined);
        const stdout: string[] = [];
        const io = {
            ...processIo,
            cwd: () => project,
            writeStdout: (text: string) => stdout.push(text),
        };
        const command = () => createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await expect(command().parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link'])).rejects.toMatchObject({
            code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
        } satisfies Partial<CliExit>);
        expect((await lstat(installPath)).isSymbolicLink()).toBe(true);
        expect(await readlink(installPath)).toBe(staleTarget);

        stdout.length = 0;
        await command().parseAsync(['node', 'modem', 'skill', 'status', '--json']);
        expect(JSON.parse(stdout.join(''))).toMatchObject({
            installations: { project: { path: installPath, status: 'stale_link' } },
        });
    });

    it('treats equivalent lexical link targets as linked by real identity', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-identity-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const project = path.join(root, 'project');
        const skillsDirectory = path.join(project, '.agents', 'skills');
        await mkdir(skillsDirectory, { recursive: true });
        const canonicalPath = path.resolve(import.meta.dirname, '../skills/modem-cli');
        // Absolute alias path differs from the canonical string but resolves to the same directory.
        const aliasPath = path.join(root, 'canonical-alias');
        await symlink(canonicalPath, aliasPath, directoryLinkType(process.platform));
        const installPath = path.join(skillsDirectory, 'modem-cli');
        await symlink(aliasPath, installPath, directoryLinkType(process.platform));

        const processIo = createProcessCliIo(() => undefined);
        const stdout: string[] = [];
        const io = {
            ...processIo,
            cwd: () => project,
            writeStdout: (text: string) => stdout.push(text),
        };
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'status', '--json']);
        expect(JSON.parse(stdout.join(''))).toMatchObject({
            installations: { project: { path: installPath, status: 'linked' } },
        });

        stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        expect(JSON.parse(stdout.join(''))).toMatchObject({ installed: false, repaired: false, status: 'linked' });
        expect(await readlink(installPath)).toBe(aliasPath);
    });

    it('installs a real project skill link when ancestors are ordinary directories', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-real-install-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const project = path.join(root, 'project');
        await mkdir(project);

        const processIo = createProcessCliIo(() => undefined);
        const stdout: string[] = [];
        const io = {
            ...processIo,
            cwd: () => project,
            writeStdout: (text: string) => stdout.push(text),
        };
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });
        const canonicalPath = path.resolve(import.meta.dirname, '../skills/modem-cli');

        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        const receipt = JSON.parse(stdout.join('')) as { path: string; canonical_path: string; installed: boolean };
        expect(receipt).toMatchObject({ installed: true, canonical_path: canonicalPath });
        expect((await lstat(receipt.path)).isSymbolicLink()).toBe(true);
        expect(await readlink(receipt.path)).toBe(canonicalPath);
        expect(await realpath(receipt.path)).toBe(await realpath(canonicalPath));
        expect(await readFile(path.join(receipt.path, 'SKILL.md'), 'utf8')).toContain('Modem CLI');
    });
});
