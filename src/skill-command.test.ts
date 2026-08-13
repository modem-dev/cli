import path from 'node:path';
import { createModemCliCommand } from './api-command.ts';
import { CliExit } from './cli-errors.ts';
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
});
