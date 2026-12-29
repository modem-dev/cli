import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { z } from 'zod';
import { runModemCli } from '../cli.ts';
import { type CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { createTestCliIo } from '../core/test-cli-io.ts';
import { createProcessCliIo, directoryLinkType } from '../output/cli-output.ts';
import { MODEM_CLI_SKILL_PATH, MODEM_CLI_VERSION } from '../package-assets.ts';
import { createModemCliCommand } from '../program.ts';
import { createCliHarness } from '../testing/cli-harness.ts';
import { SKILL_COPY_MARKER_FILE } from './skill-copy.ts';

const skillInstallReceiptSchema = z
    .object({
        protocol_version: z.literal('1'),
        ok: z.literal(true),
        data: z
            .object({
                installed: z.boolean(),
                path: z.string(),
                canonical_path: z.string(),
            })
            .loose(),
        meta: z.object({ operation_id: z.literal('skill.install') }),
    })
    .loose();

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

    it('reports but refuses to replace a link to something else that exists', async () => {
        const io = createTestCliIo({
            cwd: '/repo',
            files: { '/usr/local/lib/node_modules/@modem-dev/cli-0.0.1/skills/modem-cli/SKILL.md': 'other' },
        });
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

    it.each([
        [[], 'copied'],
        [['--link'], 'linked'],
    ] as const)('install %j repairs a link that points at nothing', async (method, status) => {
        const harness = createCliHarness();
        const installPath = '/home/test/.claude/skills/modem-cli';
        harness.io.links.set(installPath, '/old/npx-cache/skills/modem-cli');

        const before = await harness.run('skill', 'status', '--json');
        const installed = await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude', ...method);

        expect(before.data()).toMatchObject({ hosts: { claude: { user: { status: 'stale_link', target_missing: true } } } });
        expect(installed.data()).toMatchObject({ installed: true, status, previous_status: 'stale_link' });
        expect([...harness.io.links.values()]).toEqual(status === 'linked' ? [MODEM_CLI_SKILL_PATH] : []);
    });

    it('preserves a non-link substituted concurrently for the inspected stale link', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        const installPath = '/repo/.agents/skills/modem-cli';
        const staleTarget = '/old/modem-cli';
        io.links.set(installPath, staleTarget);
        const racingIo = {
            ...io,
            renameFile: async (from: string, to: string) => {
                if (from === installPath) {
                    io.links.delete(installPath);
                    io.files.set(installPath, 'concurrent owner content');
                }
                await io.renameFile(from, to);
            },
        };
        const command = createModemCliCommand({ io: racingIo, fetchImplementation: async () => new Response() });

        await expect(command.parseAsync(['node', 'modem', 'skill', 'install', '--scope', 'project', '--link'])).rejects.toMatchObject({
            code: 'CLI_SKILL_INSTALL_CONFLICT',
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

    it.each([[[]], [['--link']]])('installs %j for a person whose HOME and agent directory are links', async (method: string[]) => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-linked-home-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const dotfiles = path.join(root, 'dotfiles', 'claude');
        const realHome = path.join(root, 'real-home');
        const home = path.join(root, 'home');
        await mkdir(dotfiles, { recursive: true });
        await mkdir(realHome);
        await symlink(realHome, home, directoryLinkType(process.platform));
        await symlink(dotfiles, path.join(home, '.claude'), directoryLinkType(process.platform));
        vi.stubEnv('HOME', home);
        onTestFinished(() => {
            vi.unstubAllEnvs();
        });
        const stdout: string[] = [];
        const io: CliIo = {
            ...createProcessCliIo(() => undefined),
            cwd: () => root,
            writeStdout: (text) => stdout.push(text),
        };
        const run = async (...argv: string[]) =>
            createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync(['node', 'modem', 'skill', ...argv]);

        await run('install', '--scope', 'user', '--host', 'claude', ...method);
        expect(await readFile(path.join(dotfiles, 'skills', 'modem-cli', 'SKILL.md'), 'utf8')).toContain('Modem CLI');

        await run('uninstall', '--scope', 'user', '--host', 'claude');
        expect(await readdir(dotfiles)).toEqual(['skills']);
        expect(await readdir(path.join(dotfiles, 'skills'))).toEqual([]);
    });

    it('does not take a relative link beneath a linked directory for a broken one', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-relative-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const project = path.join(root, 'project');
        const agents = path.join(root, 'elsewhere', 'agents');
        await mkdir(path.join(agents, 'skills'), { recursive: true });
        await mkdir(path.join(root, 'elsewhere', 'mine'));
        await mkdir(project);
        await symlink(agents, path.join(project, '.agents'), directoryLinkType(process.platform));
        // Leads to `elsewhere/mine` from the directory it is really in; read against the project it leads nowhere.
        await symlink(path.join('..', '..', 'mine'), path.join(agents, 'skills', 'modem-cli'));
        const io: CliIo = { ...createProcessCliIo(() => undefined), cwd: () => project };

        await expect(
            createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'skill',
                'install',
                '--scope',
                'project',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_SKILL_STALE_LINK_REPAIR_REFUSED' });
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
        expect(JSON.parse(stdout.join(''))).toMatchObject({ data: { installed: false, status: 'linked' } });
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

describe('modem skill uninstall', () => {
    it('removes the link install created and reports nothing left', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' } });
        const dependencies = { io, fetchImplementation: fetch };
        await createModemCliCommand(dependencies).parseAsync([
            'node',
            'modem',
            'skill',
            'install',
            '--scope',
            'user',
            '--host',
            'claude',
            '--link',
        ]);
        expect(io.links.has('/home/test/.claude/skills/modem-cli')).toBe(true);
        io.stdout.length = 0;

        await createModemCliCommand(dependencies).parseAsync([
            'node',
            'modem',
            'skill',
            'uninstall',
            '--scope',
            'user',
            '--host',
            'claude',
        ]);

        expect(io.links.has('/home/test/.claude/skills/modem-cli')).toBe(false);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            ok: true,
            data: { removed: true, status: 'missing', host: 'claude', path: '/home/test/.claude/skills/modem-cli' },
        });
    });

    it('is a no-op when nothing is installed', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' } });

        await createModemCliCommand({ io, fetchImplementation: fetch }).parseAsync([
            'node',
            'modem',
            'skill',
            'uninstall',
            '--scope',
            'user',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toMatchObject({ data: { removed: false } });
    });

    it('refuses to remove a directory or a link it did not create', async () => {
        const io = createTestCliIo({ env: { HOME: '/home/test' }, files: { '/home/test/.agents/skills/modem-cli': 'someone else' } });
        io.links.set('/home/test/.cursor/skills/modem-cli', '/somewhere/else');
        const run = (host: string) =>
            createModemCliCommand({ io, fetchImplementation: fetch }).parseAsync([
                'node',
                'modem',
                'skill',
                'uninstall',
                '--scope',
                'user',
                '--host',
                host,
            ]);

        await expect(run('agents')).rejects.toMatchObject({ code: 'CLI_SKILL_UNINSTALL_REFUSED', safeDetails: { status: 'conflict' } });
        await expect(run('cursor')).rejects.toMatchObject({ code: 'CLI_SKILL_UNINSTALL_REFUSED', safeDetails: { status: 'stale_link' } });
        expect(io.links.has('/home/test/.cursor/skills/modem-cli')).toBe(true);
    });
});

describe('modem skill install: a copy, the default', () => {
    const installPath = '/repo/.agents/skills/modem-cli';
    const markerPath = `${installPath}/${SKILL_COPY_MARKER_FILE}`;
    const bundledSkill = () => readFile(path.join(MODEM_CLI_SKILL_PATH, 'SKILL.md'), 'utf8');
    const runSkill = (io: CliIo, ...argv: string[]) =>
        createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync(['node', 'modem', 'skill', ...argv]);
    const lastResult = (io: ReturnType<typeof createTestCliIo>) => {
        const result: unknown = JSON.parse(io.stdout.join(''));
        io.stdout.length = 0;
        return result;
    };
    const installationSchema = z.object({ status: z.string(), version: z.string().optional() });
    const statusReportSchema = z.object({ data: z.object({ installations: z.object({ project: installationSchema }) }) });
    const projectStatus = async (io: ReturnType<typeof createTestCliIo>) => {
        await runSkill(io, 'status', '--json');
        return statusReportSchema.parse(lastResult(io)).data.installations.project;
    };
    /** Rewrites the marker as an older CLI would have written it, over unchanged files. */
    const stampOlderVersion = (io: ReturnType<typeof createTestCliIo>) => {
        const marker = io.files.get(markerPath) ?? '';
        io.files.set(markerPath, marker.replace(`"version": "${MODEM_CLI_VERSION}"`, '"version": "0.2.1"'));
    };
    /** IO whose disk fills up exactly when the copy's marker, its last file, is written. */
    const failMarkerWrites = (io: ReturnType<typeof createTestCliIo>): CliIo => ({
        ...io,
        writeFile: async (filePath, contents) => {
            if (filePath.endsWith(SKILL_COPY_MARKER_FILE)) throw new Error('disk full');
            await io.writeFile(filePath, contents);
        },
    });
    const scratchEntries = (io: ReturnType<typeof createTestCliIo>) =>
        [...io.files.keys(), ...io.links.keys()].filter((entry) => entry.includes('.modem-cli-skill-'));

    it('installs for several hosts named with commas, each once, and lists what it did', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });

        await runSkill(io, 'install', '--scope', 'user', '--host', 'claude, cursor,claude', '--json');

        expect(lastResult(io)).toMatchObject({
            ok: true,
            data: {
                installations: [
                    { host: 'claude', installed: true, path: '/home/test/.claude/skills/modem-cli' },
                    { host: 'cursor', installed: true, path: '/home/test/.cursor/skills/modem-cli' },
                ],
            },
        });
        await expect(runSkill(io, 'install', '--scope', 'user', '--host', 'claude,vim')).rejects.toThrow(
            'host must be agents, claude, codex, cursor, or gemini',
        );
    });

    it('copies every bundled file with a marker naming this CLI version, and is idempotent', async () => {
        const io = createTestCliIo({ cwd: '/repo', env: { HOME: '/home/test' } });

        await runSkill(io, 'install', '--scope', 'project');
        expect(lastResult(io)).toMatchObject({
            ok: true,
            data: { installed: true, status: 'copied', previous_status: 'missing', version: MODEM_CLI_VERSION, path: installPath },
        });
        expect(io.links.size).toBe(0);
        expect(io.files.get(`${installPath}/SKILL.md`)).toBe(await bundledSkill());
        expect(io.files.get(`${installPath}/references/command-contract.md`)).toBe(
            await readFile(path.join(MODEM_CLI_SKILL_PATH, 'references', 'command-contract.md'), 'utf8'),
        );
        expect(JSON.parse(io.files.get(markerPath) ?? '')).toEqual({
            installed_by: '@modem-dev/cli',
            version: MODEM_CLI_VERSION,
            content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        });
        expect(scratchEntries(io)).toEqual([]);
        expect(await projectStatus(io)).toEqual({ status: 'copied', version: MODEM_CLI_VERSION });

        const filesBefore = new Map(io.files);
        await runSkill(io, 'install', '--scope', 'project');
        expect(lastResult(io)).toMatchObject({ data: { installed: false, status: 'copied', previous_status: 'copied' } });
        expect(io.files).toEqual(filesBefore);
    });

    it('reports a copy an older CLI wrote as outdated and replaces it on install', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        await runSkill(io, 'install', '--scope', 'project');
        lastResult(io);
        stampOlderVersion(io);

        expect(await projectStatus(io)).toEqual({ status: 'outdated_copy', version: '0.2.1' });

        await runSkill(io, 'install', '--scope', 'project');
        expect(lastResult(io)).toMatchObject({ data: { installed: true, status: 'copied', previous_status: 'outdated_copy' } });
        expect(await projectStatus(io)).toEqual({ status: 'copied', version: MODEM_CLI_VERSION });
        expect(scratchEntries(io)).toEqual([]);
    });

    it('refuses to replace or remove a copy whose files were changed after install', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        await runSkill(io, 'install', '--scope', 'project');
        lastResult(io);
        io.files.set(`${installPath}/SKILL.md`, 'edited by hand');

        expect(await projectStatus(io)).toEqual({ status: 'conflict' });
        await expect(runSkill(io, 'install', '--scope', 'project')).rejects.toMatchObject({
            code: 'CLI_SKILL_INSTALL_CONFLICT',
            safeDetails: { path: installPath, status: 'conflict' },
        });
        await expect(runSkill(io, 'uninstall', '--scope', 'project')).rejects.toMatchObject({ code: 'CLI_SKILL_UNINSTALL_REFUSED' });
        expect(io.files.get(`${installPath}/SKILL.md`)).toBe('edited by hand');
    });

    it.each([
        ['a hand-written skill', { [`${installPath}/SKILL.md`]: '# my own modem-cli skill' }],
        ['a forged marker', { [`${installPath}/SKILL.md`]: 'mine', [markerPath]: '{"installed_by":"someone"}' }],
    ])('refuses to replace or remove %s', async (_name, files) => {
        const io = createTestCliIo({ cwd: '/repo', files });

        expect(await projectStatus(io)).toEqual({ status: 'conflict' });
        const refusal = { code: expect.stringMatching(/^CLI_SKILL_(INSTALL_CONFLICT|UNINSTALL_REFUSED)$/u) };
        await expect(runSkill(io, 'install', '--scope', 'project')).rejects.toMatchObject(refusal);
        await expect(runSkill(io, 'install', '--scope', 'project', '--link')).rejects.toMatchObject(refusal);
        await expect(runSkill(io, 'uninstall', '--scope', 'project')).rejects.toMatchObject(refusal);
        expect(Object.fromEntries(io.files)).toEqual(files);
        expect(io.links.size).toBe(0);
    });

    it.each(['.DS_Store', 'Thumbs.db', 'references/desktop.ini'])(
        'still knows its copy when the system leaves a %s in it',
        async (name) => {
            const io = createTestCliIo({ cwd: '/repo' });
            await runSkill(io, 'install', '--scope', 'project');
            lastResult(io);
            io.files.set(`${installPath}/${name}`, 'metadata');

            expect(await projectStatus(io)).toEqual({ status: 'copied', version: MODEM_CLI_VERSION });
            await runSkill(io, 'uninstall', '--scope', 'project');
            expect(io.files.size).toBe(0);
        },
    );

    it('refuses to replace a link to somewhere else', async () => {
        const io = createTestCliIo({ cwd: '/repo', files: { '/old/npx-cache/skills/modem-cli/SKILL.md': 'another skill' } });
        io.links.set(installPath, '/old/npx-cache/skills/modem-cli');

        await expect(runSkill(io, 'install', '--scope', 'project')).rejects.toMatchObject({ code: 'CLI_SKILL_STALE_LINK_REPAIR_REFUSED' });
        expect(io.links.get(installPath)).toBe('/old/npx-cache/skills/modem-cli');
        expect(io.files.size).toBe(1);
    });

    it('replaces its own link with a copy, and its own copy with a link under --link', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        await runSkill(io, 'install', '--scope', 'project', '--link');
        lastResult(io);

        await runSkill(io, 'install', '--scope', 'project');
        expect(lastResult(io)).toMatchObject({ data: { installed: true, status: 'copied', previous_status: 'linked' } });
        expect(io.links.size).toBe(0);
        expect(io.files.has(markerPath)).toBe(true);

        await runSkill(io, 'install', '--scope', 'project', '--link');
        expect(lastResult(io)).toMatchObject({ data: { installed: true, status: 'linked', previous_status: 'copied' } });
        expect(io.links.get(installPath)).toBe(MODEM_CLI_SKILL_PATH);
        expect(io.files.size).toBe(0);
    });

    it('uninstalls its own copy, current or outdated, and leaves nothing behind', async () => {
        for (const outdated of [false, true]) {
            const io = createTestCliIo({ cwd: '/repo' });
            await runSkill(io, 'install', '--scope', 'project');
            lastResult(io);
            if (outdated) stampOlderVersion(io);

            await runSkill(io, 'uninstall', '--scope', 'project');

            expect(lastResult(io)).toMatchObject({ data: { removed: true, status: 'missing', path: installPath } });
            expect(io.files.size).toBe(0);
        }
    });

    it('puts back content substituted for its copy between the check and the replacement', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        await runSkill(io, 'install', '--scope', 'project');
        lastResult(io);
        stampOlderVersion(io);
        const racingIo: CliIo = {
            ...io,
            renameFile: async (from, to) => {
                // Someone replaces the outdated copy with their own skill just before it is moved aside.
                if (from === installPath) {
                    for (const file of [...io.files.keys()]) if (file.startsWith(`${installPath}/`)) io.files.delete(file);
                    io.files.set(`${installPath}/SKILL.md`, 'their skill');
                }
                await io.renameFile(from, to);
            },
        };

        await expect(runSkill(racingIo, 'install', '--scope', 'project')).rejects.toMatchObject({ code: 'CLI_SKILL_INSTALL_CONFLICT' });
        expect(Object.fromEntries(io.files)).toEqual({ [`${installPath}/SKILL.md`]: 'their skill' });
    });

    it('never leaves a partial copy at the install path when writing the copy fails', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        await runSkill(io, 'install', '--scope', 'project');
        lastResult(io);
        stampOlderVersion(io);
        const outdatedFiles = new Map(io.files);

        const failed = { code: 'CLI_SKILL_INSTALL_FAILED' };
        await expect(runSkill(failMarkerWrites(io), 'install', '--scope', 'project')).rejects.toMatchObject(failed);
        expect(io.files).toEqual(outdatedFiles);
        expect(await projectStatus(io)).toEqual({ status: 'outdated_copy', version: '0.2.1' });

        const fresh = createTestCliIo({ cwd: '/repo' });
        await expect(runSkill(failMarkerWrites(fresh), 'install', '--scope', 'project')).rejects.toMatchObject(failed);
        expect(fresh.files.size).toBe(0);
    });

    it('moves the previous copy back when the new one cannot be put in place', async () => {
        const io = createTestCliIo({ cwd: '/repo' });
        await runSkill(io, 'install', '--scope', 'project');
        lastResult(io);
        stampOlderVersion(io);
        const outdatedFiles = new Map(io.files);
        const failingIo: CliIo = {
            ...io,
            renameFile: async (from, to) => {
                if (from.includes('.modem-cli-skill-staging-')) throw new Error('rename failed');
                await io.renameFile(from, to);
            },
        };

        await expect(runSkill(failingIo, 'install', '--scope', 'project')).rejects.toMatchObject({ code: 'CLI_SKILL_INSTALL_FAILED' });
        expect(io.files).toEqual(outdatedFiles);
    });

    it('reports the copied state when jq fails after the copy was made', async () => {
        const io = createTestCliIo({ cwd: '/repo', runCommand: () => ({ code: 3, stdout: '', stderr: 'jq syntax error' }) });

        await expect(runSkill(io, 'install', '--scope', 'project', '--jq', 'invalid(')).rejects.toMatchObject({
            code: 'CLI_JQ_FAILED',
            safeDetails: { local_state_outcome: 'applied', skill_state: 'copied', path: installPath },
        });
        expect(io.files.has(markerPath)).toBe(true);
    });

    it('writes a real directory on disk that survives the package moving, then updates and removes it', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-skill-copy-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const project = path.join(root, 'project');
        await mkdir(project);
        const stdout: string[] = [];
        const io: CliIo = { ...createProcessCliIo(() => undefined), cwd: () => project, writeStdout: (text) => stdout.push(text) };
        const run = async (...argv: string[]) => {
            stdout.length = 0;
            await runSkill(io, ...argv);
            const result: unknown = JSON.parse(stdout.join(''));
            return result;
        };
        const copyPath = path.join(project, '.agents', 'skills', 'modem-cli');

        expect(await run('install', '--scope', 'project')).toMatchObject({ data: { installed: true, status: 'copied', path: copyPath } });
        const stats = await lstat(copyPath);
        expect(stats.isDirectory() && !stats.isSymbolicLink()).toBe(true);
        expect(await readFile(path.join(copyPath, 'SKILL.md'), 'utf8')).toBe(await bundledSkill());
        expect((await readdir(copyPath)).sort()).toEqual([SKILL_COPY_MARKER_FILE, 'SKILL.md', 'references']);
        // No staging or displaced directory is left beside `skills/`.
        expect(await readdir(path.join(project, '.agents'))).toEqual(['skills']);
        expect(await run('install', '--scope', 'project')).toMatchObject({ data: { installed: false, status: 'copied' } });

        const marker = path.join(copyPath, SKILL_COPY_MARKER_FILE);
        await writeFile(marker, (await readFile(marker, 'utf8')).replace(`"version": "${MODEM_CLI_VERSION}"`, '"version": "0.2.1"'));
        expect(await run('status', '--json')).toMatchObject({
            data: { installations: { project: { path: copyPath, status: 'outdated_copy', version: '0.2.1' } } },
        });
        expect(await run('install', '--scope', 'project')).toMatchObject({ data: { installed: true, previous_status: 'outdated_copy' } });
        expect(await readdir(path.join(project, '.agents'))).toEqual(['skills']);

        expect(await run('uninstall', '--scope', 'project')).toMatchObject({ data: { removed: true } });
        await expect(lstat(copyPath)).rejects.toMatchObject({ code: 'ENOENT' });

        // A hand-written skill directory on disk is refused and kept.
        await mkdir(copyPath);
        await writeFile(path.join(copyPath, 'SKILL.md'), 'mine');
        await expect(run('install', '--scope', 'project')).rejects.toMatchObject({ code: 'CLI_SKILL_INSTALL_CONFLICT' });
        await expect(run('uninstall', '--scope', 'project')).rejects.toMatchObject({ code: 'CLI_SKILL_UNINSTALL_REFUSED' });
        expect(await readFile(path.join(copyPath, 'SKILL.md'), 'utf8')).toBe('mine');
    });
});

describe('modem skill: refusals and recovery', () => {
    it('uninstall says the skill was removed when only the result could not be delivered', async () => {
        const harness = createCliHarness();
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');

        const removed = await harness.run('skill', 'uninstall', '--scope', 'user', '--host', 'claude', '--jq', '.data');
        const again = await harness.run('skill', 'uninstall', '--scope', 'user', '--host', 'claude', '--jq', '.data');

        expect(removed.envelope().error?.details).toMatchObject({ local_state_outcome: 'applied' });
        // Nothing was there the second time, so nothing is claimed.
        expect(again.exitCode).not.toBe(0);
        expect(again.envelope().error?.details).not.toHaveProperty('local_state_outcome');
    });

    it('says where the previous skill is when it could be neither replaced nor put back', async () => {
        const harness = createCliHarness();
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude', '--link');
        let renames = 0;
        const io = {
            ...harness.io,
            // Moving the link aside works; everything after that fails.
            renameFile: async (from: string, to: string) => {
                renames += 1;
                if (renames > 1) throw new Error('EIO');
                await harness.io.renameFile(from, to);
            },
        };

        const exitCode = await runModemCli(['skill', 'install', '--scope', 'user', '--host', 'claude'], {
            io,
            fetchImplementation: harness.fake.fetch,
        });

        expect(exitCode).toBe(1);
        const failure = z
            .object({ error: z.object({ code: z.string(), details: z.object({ previous_path: z.string() }) }) })
            .parse(JSON.parse(harness.io.stdout.at(-1) ?? ''));
        expect(failure.error.code).toBe('CLI_SKILL_INSTALL_FAILED');
        expect(harness.io.links.has(failure.error.details.previous_path)).toBe(true);
    });

    it.each([
        [['--scope', 'global'], 'scope must be'],
        [['--scope', 'user', '--host', 'emacs'], 'host must be'],
    ])('rejects %j', async (options, message) => {
        const result = await createCliHarness().run('skill', 'install', ...options);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_ARGUMENT_INVALID', message: expect.stringContaining(message) });
    });
});
