import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAppliedLocalStateOutputFailure } from '../core/cli-errors.ts';
import type { CliPathState } from '../core/cli-io.ts';
import { isProcessBackedCliIo, writeBoundedCommandPayload } from '../output/command-output.ts';
import { addJqOutputOption } from '../output/jq-output.ts';
import { MODEM_CLI_SKILL_PATH } from '../package-assets.ts';
import { assertNoSymlinkOrJunctionAncestors, pathsResolveToSameRealIdentity } from '../safety/fs-containment.ts';

type SkillInstallScope = 'project' | 'user';
const skillHosts = ['agents', 'claude', 'codex', 'cursor', 'gemini'] as const;
type SkillHost = (typeof skillHosts)[number];
const skillHostSchema = z.enum(skillHosts);
const skillHostDirectoryNames = {
    agents: '.agents',
    claude: '.claude',
    codex: '.codex',
    cursor: '.cursor',
    gemini: '.gemini',
} satisfies Readonly<Record<SkillHost, string>>;
const DEFAULT_SKILL_HOST: SkillHost = 'agents';

interface SkillStatusOptions {
    readonly json?: boolean;
    readonly jq?: string;
}

interface SkillInstallOptions {
    readonly scope: SkillInstallScope;
    readonly host: SkillHost;
    readonly link: boolean;
    readonly jq?: string;
}

/** Registers canonical skill path, installation status, and safe symlink installation commands. */
export function registerSkillCommand(program: Command, dependencies: CliCommandDependencies): void {
    const skill = program.command('skill').description('Locate or install the bundled Modem CLI agent skill');
    skill.action(() => skill.outputHelp());

    skill
        .command('path')
        .description('Print the canonical bundled skill directory')
        .action(() => {
            dependencies.io.writeStdout(`${MODEM_CLI_SKILL_PATH}\n`);
        });

    addJqOutputOption(
        skill
            .command('status')
            .description('Report project and user skill installation state')
            .option('--json', 'emit compact machine-readable output'),
    ).action(async (options: SkillStatusOptions) => {
        await writeBoundedCommandPayload(dependencies.io, {
            payload: await createSkillStatusReport(dependencies),
            meta: { operation_id: 'skill.status' },
            format: options.json ? 'json' : undefined,
            jq: options.jq,
        });
    });

    addJqOutputOption(
        skill
            .command('install')
            .description('Link the bundled skill into a standard agent skill directory')
            .requiredOption('--scope <scope>', 'project or user', parseSkillScope)
            .option('--host <host>', 'agents, claude, codex, cursor, or gemini', parseSkillHost, DEFAULT_SKILL_HOST)
            .requiredOption('--link', 'install a link so CLI upgrades update the skill; stale links require manual removal'),
    ).action(async (options: SkillInstallOptions) => {
        await installBundledSkill(options, dependencies);
    });
}

/** Returns the canonical skill location and every host's state; `installations` repeats the default host under a stable name. */
async function createSkillStatusReport(dependencies: CliCommandDependencies) {
    const hosts = Object.fromEntries(
        await Promise.all(
            skillHosts.map(async (host) => [
                host,
                {
                    project: await inspectSkillInstallation('project', host, dependencies),
                    user: await inspectSkillInstallation('user', host, dependencies),
                },
            ]),
        ),
    );
    return {
        canonical_path: MODEM_CLI_SKILL_PATH,
        installations: hosts[DEFAULT_SKILL_HOST],
        hosts,
    };
}

/**
 * Creates an idempotent canonical symlink and refuses to replace an existing path.
 *
 * A stale link cannot be captured and replaced atomically across POSIX symlinks and Windows
 * junctions. Automatic repair therefore refuses the path so a concurrent non-link substitution is
 * never unlinked.
 */
async function installBundledSkill(options: SkillInstallOptions, dependencies: CliCommandDependencies): Promise<void> {
    const installPath = resolveSkillInstallPath(options.scope, dependencies, options.host);
    if (installPath === undefined) {
        throw new CliExit('HOME is required for user-scoped skill installation', 3, {
            code: 'CLI_SKILL_HOME_REQUIRED',
        });
    }
    const state = await dependencies.io.inspectPath(installPath);
    const status = await classifySkillInstallState(installPath, state, dependencies);
    // Only a link is ever replaced. A real file or directory is somebody else's content, and deleting
    // it to install a skill would be destructive well beyond what this command was asked to do.
    if (status === 'conflict') {
        throw new CliExit(`Skill install target already exists and was not replaced: ${installPath}`, 3, {
            code: 'CLI_SKILL_INSTALL_CONFLICT',
            safeDetails: { path: installPath, status },
            nextSteps: [{ action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] }],
        });
    }

    if (status === 'stale_link') {
        throw new CliExit(`Stale skill link was not repaired automatically: ${installPath}`, 3, {
            code: 'CLI_SKILL_STALE_LINK_REPAIR_REFUSED',
            safeDetails: { path: installPath, status, previous_target: state.kind === 'symlink' ? state.target : undefined },
            nextSteps: [{ action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] }],
        });
    }

    if (status === 'missing') {
        // Refuse linked parents before mkdir; final-leaf no-follow stays with the IO layer that creates
        // the install link itself.
        if (isProcessBackedCliIo(dependencies.io)) {
            await assertNoSymlinkOrJunctionAncestors(installPath, {
                boundaryDirectory: skillInstallContainmentBoundary(options.scope, dependencies),
            });
        }
        try {
            await dependencies.io.mkdir(path.dirname(installPath));
            await dependencies.io.symlinkDirectory(MODEM_CLI_SKILL_PATH, installPath);
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            throw new CliExit(`Bundled skill link could not be created: ${installPath}`, 1, {
                code: 'CLI_SKILL_INSTALL_FAILED',
                cause,
            });
        }
    }
    const payload = {
        installed: status !== 'linked',
        repaired: false,
        status: 'linked',
        host: options.host,
        path: installPath,
        canonical_path: MODEM_CLI_SKILL_PATH,
    };
    try {
        await writeBoundedCommandPayload(dependencies.io, {
            payload,
            meta: { operation_id: 'skill.install' },
            jq: options.jq,
        });
    } catch (cause) {
        if (!payload.installed) throw cause;
        throw createAppliedLocalStateOutputFailure(cause, {
            local_state_outcome: 'applied',
            skill_state: 'linked',
            path: installPath,
        });
    }
}

/** Inspects one host's scope target without following unrelated symlinks. */
async function inspectSkillInstallation(scope: SkillInstallScope, host: SkillHost, dependencies: CliCommandDependencies) {
    const installPath = resolveSkillInstallPath(scope, dependencies, host);
    if (installPath === undefined) return { path: null, status: 'unavailable' };
    return {
        path: installPath,
        status: await classifySkillInstallState(installPath, await dependencies.io.inspectPath(installPath), dependencies),
    };
}

/**
 * Classifies missing, canonical, stale-symlink, and conflicting install states.
 *
 * On a real filesystem the installed link is matched by resolved target identity, not by normalized
 * link text — relative paths and alternate lexical spellings that denote the same directory count as
 * linked. In-memory test doubles fall back to lexical comparison because they have no inodes.
 */
async function classifySkillInstallState(
    installPath: string,
    state: CliPathState,
    dependencies: CliCommandDependencies,
): Promise<'missing' | 'linked' | 'stale_link' | 'conflict'> {
    if (state.kind === 'missing') return 'missing';
    if (state.kind !== 'symlink') return 'conflict';
    if (isProcessBackedCliIo(dependencies.io)) {
        return (await pathsResolveToSameRealIdentity(installPath, MODEM_CLI_SKILL_PATH)) ? 'linked' : 'stale_link';
    }
    const resolvedTarget = path.resolve(path.dirname(installPath), state.target);
    return path.normalize(resolvedTarget) === path.normalize(MODEM_CLI_SKILL_PATH) ? 'linked' : 'stale_link';
}

/** Resolves one host's project or user installation path, or `undefined` when a user scope has no HOME. */
function resolveSkillInstallPath(
    scope: SkillInstallScope,
    dependencies: CliCommandDependencies,
    host: SkillHost = DEFAULT_SKILL_HOST,
): string | undefined {
    const hostDirectory = skillHostDirectoryNames[host];
    if (scope === 'project') return path.join(dependencies.io.cwd(), hostDirectory, 'skills', 'modem-cli');
    const home = dependencies.io.env.HOME?.trim();
    return home ? path.join(home, hostDirectory, 'skills', 'modem-cli') : undefined;
}

/** Project installs stay under cwd; user installs stay under HOME — the portable ancestor walk stops there. */
function skillInstallContainmentBoundary(scope: SkillInstallScope, dependencies: CliCommandDependencies): string {
    if (scope === 'project') return dependencies.io.cwd();
    const home = dependencies.io.env.HOME?.trim();
    if (!home) {
        throw new CliExit('HOME is required for user-scoped skill installation', 3, {
            code: 'CLI_SKILL_HOME_REQUIRED',
        });
    }
    return home;
}

/** Validates the two portable installation scopes. */
function parseSkillScope(value: string): SkillInstallScope {
    if (value === 'project' || value === 'user') return value;
    throw new InvalidArgumentError('scope must be project or user');
}

/** Validates common agent hosts that discover filesystem-installed skills. */
function parseSkillHost(value: string): SkillHost {
    const result = skillHostSchema.safeParse(value);
    if (result.success) return result.data;
    throw new InvalidArgumentError('host must be agents, claude, codex, cursor, or gemini');
}
