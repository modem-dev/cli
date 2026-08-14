import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import type { CliCommandDependencies } from './cli-dependencies.ts';
import { CliExit } from './cli-errors.ts';
import type { CliPathState } from './cli-io.ts';
import { writeDiscoveryPayload } from './cli-output.ts';
import { isProcessBackedCliIo } from './command-output.ts';
import { assertNoSymlinkOrJunctionAncestors, pathsResolveToSameRealIdentity } from './fs-containment.ts';

const MODEM_CLI_SKILL_PATH = path.resolve(import.meta.dirname, '../skills/modem-cli');
type SkillInstallScope = 'project' | 'user';
const skillHostDirectoryNames = {
    agents: '.agents',
    claude: '.claude',
    codex: '.codex',
    cursor: '.cursor',
    gemini: '.gemini',
} as const;
type SkillHost = keyof typeof skillHostDirectoryNames;
const DEFAULT_SKILL_HOST: SkillHost = 'agents';

interface SkillStatusOptions {
    readonly json?: boolean;
}

interface SkillInstallOptions {
    readonly scope: SkillInstallScope;
    readonly host: SkillHost;
    readonly link: boolean;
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

    skill
        .command('status')
        .description('Report project and user skill installation state')
        .option('--json', 'emit compact machine-readable output')
        .action(async (options: SkillStatusOptions) => {
            writeDiscoveryPayload(dependencies.io, await createSkillStatusReport(dependencies), options.json);
        });

    skill
        .command('install')
        .description('Link the bundled skill into a standard agent skill directory')
        .requiredOption('--scope <scope>', 'project or user', parseSkillScope)
        .option('--host <host>', 'agents, claude, codex, cursor, or gemini', parseSkillHost, DEFAULT_SKILL_HOST)
        .requiredOption('--link', 'install a link so CLI upgrades update the skill; re-run to repair a stale link')
        .action(async (options: SkillInstallOptions) => {
            await installBundledSkill(options, dependencies);
        });
}

/** Returns the canonical skill location and every host's state; `installations` repeats the default host under a stable name. */
async function createSkillStatusReport(dependencies: CliCommandDependencies) {
    const hosts = Object.fromEntries(
        await Promise.all(
            (Object.keys(skillHostDirectoryNames) as SkillHost[]).map(async (host) => [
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
        next_steps: [
            {
                action: 'install_project_skill',
                argv: ['modem', 'skill', 'install', '--scope', 'project', '--link'],
            },
        ],
    };
}

/**
 * Creates an idempotent canonical symlink, repoints a link left behind by an earlier install, and
 * refuses to replace anything that is not a link.
 *
 * The stale case is the ordinary consequence of an upgrade rather than an edge case: the canonical
 * path lives inside the installed package, so a version-scoped install directory (`.../@modem/cli`
 * under a new version, an npx cache entry, a moved global prefix) leaves the previous link pointing
 * at a directory that no longer exists. Refusing to repair it would leave the agent reading an
 * obsolete or broken skill with no supported command to fix it, contradicting `--link`'s promise
 * that upgrades keep the skill current.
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

    if (status === 'missing' || status === 'stale_link') {
        // Refuse linked parents before mkdir or destructive stale-link removal; final-leaf no-follow
        // stays with the IO layer that creates/removes the install link itself.
        if (isProcessBackedCliIo(dependencies.io)) {
            await assertNoSymlinkOrJunctionAncestors(installPath, {
                boundaryDirectory: skillInstallContainmentBoundary(options.scope, dependencies),
            });
        }
        try {
            if (status === 'stale_link') await dependencies.io.removeDirectoryLink(installPath);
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
    writeDiscoveryPayload(
        dependencies.io,
        {
            ok: true,
            installed: status !== 'linked',
            repaired: status === 'stale_link',
            status: 'linked',
            host: options.host,
            path: installPath,
            canonical_path: MODEM_CLI_SKILL_PATH,
            ...(status === 'stale_link' && state.kind === 'symlink' ? { previous_target: state.target } : {}),
        },
        true,
    );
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
    if (value in skillHostDirectoryNames) return value as SkillHost;
    throw new InvalidArgumentError('host must be agents, claude, codex, cursor, or gemini');
}
