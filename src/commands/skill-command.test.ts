import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { createTestCliIo } from '../core/test-cli-io.ts';
import { createProcessCliIo, directoryLinkType } from '../output/cli-output.ts';
import { createModemCliCommand } from './api-command.ts';

const skillInstallReceiptSchema = z
    .object({
        protocol_version: z.literal('1'),
        ok: z.literal(true),
        data: z
            .object({
                installed: z.boolean(),
                repaired: z.boolean().optional(),
                path: z.string(),
                canonical_path: z.string(),
            })
            .passthrough(),
        meta: z.object({ operation_id: z.literal('skill.install') }),
    })
    .passthrough();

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

        expect(io.stdout.join('').trim()).toBe(path.resolve(import.meta.dirname, '../../skills/modem-cli'));
        expect(fetchCalls).toBe(0);
    });

    it('links the whole bundled skill directory into project agent skills and is idempotent', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        const first = skillInstallReceiptSchema.parse(JSON.parse(io.stdout.join('')));
        expect(first.data.installed).toBe(true);
        expect(first.data.path).toBe('/repo/.agents/skills/modem-cli');
        expect(io.links.get(first.data.path)).toBe(first.data.canonical_path);

        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            protocol_version: '1',
            ok: true,
            data: { installed: false, status: 'linked' },
            meta: { operation_id: 'skill.install' },
        });
    });

    it('reports the linked state when jq fails after creating the skill link', async () => {
        const installPath = '/repo/.agents/skills/modem-cli';
        const io = createTestCliIo({
            cwd: '/repo',
            env: { HOME: '/home/test' },
            runCommand: () => ({ code: 3, stdout: '', stderr: 'jq syntax error' }),
        });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await expect(
            command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link', '--jq', 'invalid(']),
        ).rejects.toMatchObject({
            code: 'CLI_JQ_FAILED',
            safeDetails: {
                jq_exit_code: 3,
                local_state_outcome: 'applied',
                skill_state: 'linked',
                path: installPath,
            },
        });
        expect(io.links.get(installPath)).toBe(path.resolve(import.meta.dirname, '../../skills/modem-cli'));
    });

    it('reports project and user installation states as machine-readable JSON', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'status', '--json']);

        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            protocol_version: '1',
            ok: true,
            data: {
                installations: {
                    project: { path: '/repo/.agents/skills/modem-cli', status: 'missing' },
                    user: { path: '/home/test/.agents/skills/modem-cli', status: 'missing' },
                },
            },
            meta: { operation_id: 'skill.status' },
        });
        expect(JSON.parse(io.stdout.join(''))).not.toHaveProperty('next_steps');
    });

    it('refuses to replace an existing project path', async () => {
        const io = createTestCliIo({ cwd: '/repo', files: { '.agents/skills/modem-cli': 'unrelated' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await expect(command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link'])).rejects.toMatchObject({
            code: 'CLI_SKILL_INSTALL_CONFLICT',
        } satisfies Partial<CliExit>);
    });

    it('reports but refuses to automatically repair a stale link', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        const installPath = '/repo/.agents/skills/modem-cli';
        const previousTarget = '/usr/local/lib/node_modules/@modem-dev/cli-0.0.1/skills/modem-cli';
        io.links.set(installPath, previousTarget);
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'status', '--json']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            data: { installations: { project: { path: installPath, status: 'stale_link' } } },
        });

        await expect(command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link'])).rejects.toMatchObject({
            code: 'CLI_SKILL_STALE_LINK_REPAIR_REFUSED',
            safeDetails: { path: installPath, previous_target: previousTarget },
        } satisfies Partial<CliExit>);
        expect(io.links.get(installPath)).toBe(previousTarget);
    });

    it('preserves a non-link substituted concurrently for the inspected stale link', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        const installPath = '/repo/.agents/skills/modem-cli';
        const staleTarget = '/old/modem-cli';
        const originalInspectPath = io.inspectPath;
        io.links.set(installPath, staleTarget);
        let substituted = false;
        const racingIo = {
            ...io,
            inspectPath: async (candidatePath: string) => {
                const state = await originalInspectPath(candidatePath);
                if (!substituted && candidatePath === installPath) {
                    substituted = true;
                    io.links.delete(installPath);
                    io.files.set(installPath, 'concurrent owner content');
                }
                return state;
            },
        };
        const command = createModemCliCommand({ io: racingIo, fetchImplementation: async () => new Response() });

        await expect(command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link'])).rejects.toMatchObject({
            code: 'CLI_SKILL_STALE_LINK_REPAIR_REFUSED',
        } satisfies Partial<CliExit>);
        expect(io.files.get(installPath)).toBe('concurrent owner content');
        expect(io.links.has(installPath)).toBe(false);
    });

    it('discovers and installs the bundled skill for common agent hosts', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'skill', 'status', '--json']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            data: {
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
            },
        });

        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'user', '--host', 'claude', '--link']);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            data: {
                installed: true,
                host: 'claude',
                path: '/home/test/.claude/skills/modem-cli',
            },
        });
    });

    it('refuses install when a parent directory is a symlink', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-parent-link-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const realAgents = path.join(root, 'real-agents');
        const project = path.join(root, 'project');
        await mkdir(path.join(realAgents, 'skills'), { recursive: true });
        await mkdir(project, { recursive: true });
        await symlink(realAgents, path.join(project, '.agents'), directoryLinkType(process.platform));
        const installPath = path.join(project, '.agents', 'skills', 'modem-cli');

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
        await expect(lstat(installPath)).rejects.toMatchObject({ code: 'ENOENT' });

        stdout.length = 0;
        await command().parseAsync(['node', 'modem', 'skill', 'status', '--json']);
        expect(JSON.parse(stdout.join(''))).toMatchObject({
            data: { installations: { project: { path: installPath, status: 'missing' } } },
        });
    });

    it('treats equivalent lexical link targets as linked by real identity', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-identity-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const project = path.join(root, 'project');
        const skillsDirectory = path.join(project, '.agents', 'skills');
        await mkdir(skillsDirectory, { recursive: true });
        const canonicalPath = path.resolve(import.meta.dirname, '../../skills/modem-cli');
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
            data: { installations: { project: { path: installPath, status: 'linked' } } },
        });

        stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        expect(JSON.parse(stdout.join(''))).toMatchObject({ data: { installed: false, repaired: false, status: 'linked' } });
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
        const canonicalPath = path.resolve(import.meta.dirname, '../../skills/modem-cli');

        await command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link']);
        const receipt = skillInstallReceiptSchema.parse(JSON.parse(stdout.join('')));
        expect(receipt.data).toMatchObject({ installed: true, canonical_path: canonicalPath });
        expect((await lstat(receipt.data.path)).isSymbolicLink()).toBe(true);
        expect(await readlink(receipt.data.path)).toBe(canonicalPath);
        expect(await realpath(receipt.data.path)).toBe(await realpath(canonicalPath));
        expect(await readFile(path.join(receipt.data.path, 'SKILL.md'), 'utf8')).toContain('Modem CLI');
    });
});
