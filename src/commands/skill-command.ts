import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAppliedLocalStateOutputFailure } from '../core/cli-errors.ts';
import type { CliPathState } from '../core/cli-io.ts';
import { isProcessBackedCliIo, writeBoundedCommandPayload } from '../output/command-output.ts';
import { addCommandOutputOptions, type CommandOutputOptions } from '../output/output-options.ts';
import { MODEM_CLI_SKILL_PATH, MODEM_CLI_VERSION } from '../package-assets.ts';
import { assertNoSymlinkOrJunctionAncestors, pathsResolveToSameRealIdentity } from '../safety/fs-containment.ts';
import { recordOnboardingEvent, toTelemetryHost } from '../telemetry/onboarding-telemetry.ts';
import { inspectSkillCopy, writeBundledSkillCopy } from './skill-copy.ts';

/** Where a skill install lives: this project's directory, or the person's home. */
export type SkillInstallScope = 'project' | 'user';
const skillHosts = ['agents', 'claude', 'codex', 'cursor', 'gemini'] as const;
/** An agent host that discovers skills from a `skills/` directory. */
export type SkillHost = (typeof skillHosts)[number];
const skillHostSchema = z.enum(skillHosts);
const skillHostDirectoryNames = {
    agents: '.agents',
    claude: '.claude',
    codex: '.codex',
    cursor: '.cursor',
    gemini: '.gemini',
} satisfies Readonly<Record<SkillHost, string>>;
const DEFAULT_SKILL_HOST: SkillHost = 'agents';

/** How `skill install` puts the skill in place: a copy of the bundled files (the default) or a link to them. */
export type SkillInstallMethod = 'copy' | 'link';

interface SkillInstallOptions extends CommandOutputOptions {
    readonly scope: SkillInstallScope;
    readonly host: SkillHost;
    readonly link?: boolean;
}

/** Registers canonical skill path, installation status, and safe copy or link installation commands. */
export function registerSkillCommand(program: Command, dependencies: CliCommandDependencies): void {
    const skill = program.command('skill').description('Locate or install the bundled Modem CLI agent skill');
    skill.action(() => skill.outputHelp());

    addCommandOutputOptions(
        skill.command('path').description('Print the canonical bundled skill directory; --json wraps it as {"path": "..."}'),
    ).action(async (options: CommandOutputOptions) => {
        // A bare path unless a machine format was asked for by name, so `cd "$(modem skill path)"` works.
        if (options.format === undefined || options.format === 'text') {
            if (options.jq !== undefined) throw new CliExit('--jq needs --json for the skill path', 3, { code: 'CLI_USAGE_ERROR' });
            dependencies.io.writeStdout(`${MODEM_CLI_SKILL_PATH}\n`);
            return;
        }
        await writeBoundedCommandPayload(dependencies.io, {
            payload: { path: MODEM_CLI_SKILL_PATH },
            meta: { operation_id: 'skill.path' },
            format: options.format,
            jq: options.jq,
        });
    });

    addCommandOutputOptions(skill.command('status').description('Report project and user skill installation state')).action(
        async (options: CommandOutputOptions) => {
            await writeBoundedCommandPayload(dependencies.io, {
                payload: await createSkillStatusReport(dependencies),
                meta: { operation_id: 'skill.status' },
                format: options.format,
                jq: options.jq,
            });
        },
    );

    addCommandOutputOptions(
        skill
            .command('install')
            .description('Copy the bundled skill into a standard agent skill directory; run it again after a CLI upgrade')
            .requiredOption('--scope <scope>', 'project or user', parseSkillScope)
            .option('--host <host>', 'agents, claude, codex, cursor, or gemini', parseSkillHost, DEFAULT_SKILL_HOST)
            .option('--link', 'link to the bundled skill instead of copying it; the link breaks when the package moves'),
    ).action(async (options: SkillInstallOptions) => {
        await runSkillInstallCommand(options, dependencies);
    });

    addCommandOutputOptions(
        skill
            .command('uninstall')
            .description('Remove the copy or link `skill install` created; anything else at that path is left alone')
            .requiredOption('--scope <scope>', 'project or user', parseSkillScope)
            .option('--host <host>', 'agents, claude, codex, cursor, or gemini', parseSkillHost, DEFAULT_SKILL_HOST),
    ).action(async (options: Omit<SkillInstallOptions, 'link'>) => {
        const payload = await uninstallBundledSkill(options.scope, options.host, dependencies);
        try {
            await writeBoundedCommandPayload(dependencies.io, {
                payload,
                meta: { operation_id: 'skill.uninstall' },
                format: options.format,
                jq: options.jq,
            });
        } catch (cause) {
            if (!payload.removed) throw cause;
            throw createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied', path: payload.path });
        }
    });
}

/**
 * What is at one skill install path. `linked` and `copied` are this CLI's own, current link or copy;
 * `outdated_copy` is its own copy written by another CLI version or with other content; `stale_link` is a
 * link somewhere else and `conflict` anything else — neither is ever replaced or removed.
 */
export type SkillInstallStatus = 'missing' | 'linked' | 'copied' | 'outdated_copy' | 'stale_link' | 'conflict';

/** A classified install path; `version` is the CLI version that wrote an own copy. */
interface SkillInstallState {
    readonly status: SkillInstallStatus;
    readonly version?: string;
}

/** The states `skill install` may replace and `skill uninstall` may remove. */
type OwnSkillStatus = 'linked' | 'copied' | 'outdated_copy';

/** What installing the bundled skill did. */
export interface SkillInstallResult {
    /** False when the skill was already in place this way and current. */
    readonly installed: boolean;
    readonly repaired: false;
    readonly status: 'linked' | 'copied';
    /** What was at the path before: nothing, or this CLI's own link or copy, which was replaced. */
    readonly previous_status: 'missing' | OwnSkillStatus;
    /** The CLI version stamped into a copy. */
    readonly version?: string;
    readonly host: SkillHost;
    readonly path: string;
    readonly canonical_path: string;
}

/** What removing the bundled skill did. */
export interface SkillUninstallResult {
    readonly removed: boolean;
    readonly status: 'missing';
    readonly host: SkillHost;
    readonly path: string;
}

/**
 * Removes the skill for one host and scope, only when it is this CLI's own link or copy.
 *
 * A missing path is a no-op. A directory without this CLI's marker (or whose files changed since), or a
 * link to somewhere else, was not created by `skill install` and is refused rather than deleted.
 */
export async function uninstallBundledSkill(
    scope: SkillInstallScope,
    host: SkillHost,
    dependencies: CliCommandDependencies,
): Promise<SkillUninstallResult> {
    const installPath = requireSkillInstallPath(scope, host, dependencies);
    const pathState = await dependencies.io.inspectPath(installPath);
    const { status } = await classifySkillInstallState(installPath, pathState, dependencies);
    if (status === 'missing') return { removed: false, status: 'missing', host, path: installPath };
    if (status === 'stale_link' || status === 'conflict') {
        throw new CliExit(`Skill path was not created by this CLI and was not removed: ${installPath}`, 3, {
            code: 'CLI_SKILL_UNINSTALL_REFUSED',
            safeDetails: { path: installPath, status },
            nextStep: { action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] },
        });
    }
    if (status === 'linked') {
        await dependencies.io.removeDirectoryLink(installPath);
    } else {
        await assertSkillPathAncestorsAreReal(installPath, scope, dependencies);
        const asidePath = await displaceOwnSkill(installPath, pathState, status, dependencies);
        await dependencies.io.removeDirectory(asidePath);
    }
    return { removed: true, status: 'missing', host, path: installPath };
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

/** Runs `skill install` and writes its result; a result that cannot be written still reports what changed. */
async function runSkillInstallCommand(options: SkillInstallOptions, dependencies: CliCommandDependencies): Promise<void> {
    const payload = await installBundledSkill(options.scope, options.host, options.link === true ? 'link' : 'copy', dependencies);
    try {
        await writeBoundedCommandPayload(dependencies.io, {
            payload,
            meta: { operation_id: 'skill.install' },
            format: options.format,
            jq: options.jq,
        });
    } catch (cause) {
        if (!payload.installed) throw cause;
        throw createAppliedLocalStateOutputFailure(cause, {
            local_state_outcome: 'applied',
            skill_state: payload.status,
            path: payload.path,
        });
    }
}

/**
 * Installs the bundled skill for one host and scope as a copy or a link, and is idempotent.
 *
 * Only this CLI's own link or copy is ever replaced; it is first moved aside and checked again, so a
 * concurrent substitution is put back rather than deleted. A real file, a directory this CLI did not write,
 * or a link to somewhere else is refused: deleting it to install a skill would be destructive well beyond
 * what this command was asked to do. A stale link cannot be captured and replaced atomically across POSIX
 * symlinks and Windows junctions, and may not be this CLI's, so it is refused too.
 */
export async function installBundledSkill(
    scope: SkillInstallScope,
    host: SkillHost,
    method: SkillInstallMethod,
    dependencies: CliCommandDependencies,
): Promise<SkillInstallResult> {
    const { io } = dependencies;
    const installPath = requireSkillInstallPath(scope, host, dependencies);
    const pathState = await io.inspectPath(installPath);
    const { status } = await classifySkillInstallState(installPath, pathState, dependencies);
    if (status === 'conflict') {
        throw new CliExit(`Skill install target already exists and was not replaced: ${installPath}`, 3, {
            code: 'CLI_SKILL_INSTALL_CONFLICT',
            safeDetails: { path: installPath, status },
            nextStep: { action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] },
        });
    }
    if (status === 'stale_link') {
        throw new CliExit(`Stale skill link was not repaired automatically: ${installPath}`, 3, {
            code: 'CLI_SKILL_STALE_LINK_REPAIR_REFUSED',
            safeDetails: { path: installPath, status, previous_target: pathState.kind === 'symlink' ? pathState.target : undefined },
            nextStep: { action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] },
        });
    }

    const wanted = method === 'link' ? 'linked' : 'copied';
    if (status !== wanted) {
        // Refuse linked parents before mkdir; final-leaf no-follow stays with the IO layer that creates
        // the install link or renames the copy into place.
        await assertSkillPathAncestorsAreReal(installPath, scope, dependencies);
        const stagingPath = method === 'copy' ? skillScratchPath(installPath, 'staging') : undefined;
        try {
            await io.mkdir(path.dirname(installPath));
            if (stagingPath === undefined) {
                const link = () => io.symlinkDirectory(MODEM_CLI_SKILL_PATH, installPath);
                await putSkillInPlace(installPath, pathState, status, link, dependencies);
            } else {
                await writeBundledSkillCopy(io, stagingPath);
                await putSkillInPlace(installPath, pathState, status, () => io.renameFile(stagingPath, installPath), dependencies);
            }
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            const failure = stagingPath === undefined ? 'Bundled skill link could not be created' : 'Bundled skill could not be copied';
            throw new CliExit(`${failure}: ${installPath}`, 1, { code: 'CLI_SKILL_INSTALL_FAILED', cause });
        } finally {
            if (stagingPath !== undefined && (await io.inspectPath(stagingPath)).kind !== 'missing') await io.removeDirectory(stagingPath);
        }
        // The portable `.agents` target is not one agent, so it is reported without a host.
        recordOnboardingEvent(dependencies, 'skill_installed', { host: toTelemetryHost(host), user_scope: scope === 'user' });
    }
    const result: SkillInstallResult = {
        installed: status !== wanted,
        repaired: false,
        status: wanted,
        previous_status: status,
        host,
        path: installPath,
        canonical_path: MODEM_CLI_SKILL_PATH,
    };
    return method === 'copy' ? { ...result, version: MODEM_CLI_VERSION } : result;
}

/**
 * Puts a new link or copy at the install path. An own link or copy already there is moved aside first and
 * removed only once the new one is in place; if placing fails, it is moved back.
 */
async function putSkillInPlace(
    installPath: string,
    pathState: CliPathState,
    status: 'missing' | OwnSkillStatus,
    place: () => Promise<void>,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const { io } = dependencies;
    if (status === 'missing') {
        await place();
        return;
    }
    const asidePath = await displaceOwnSkill(installPath, pathState, status, dependencies);
    try {
        await place();
    } catch (cause) {
        try {
            await io.renameFile(asidePath, installPath);
        } catch {
            throw new CliExit(`Bundled skill could not be installed, and the previous one was left at ${asidePath}`, 1, {
                code: 'CLI_SKILL_INSTALL_FAILED',
                safeDetails: { path: installPath, previous_path: asidePath },
                cause,
            });
        }
        throw cause;
    }
    if (status === 'linked') await io.removeDirectoryLink(asidePath);
    else await io.removeDirectory(asidePath);
}

/**
 * Moves this CLI's own link or copy from the install path to a scratch path, then checks that what moved is
 * still what was classified: the same link text, or a copy that still carries a valid marker. Anything else
 * was substituted in between, so it is moved back and the install path is refused.
 */
async function displaceOwnSkill(
    installPath: string,
    pathState: CliPathState,
    status: OwnSkillStatus,
    dependencies: CliCommandDependencies,
): Promise<string> {
    const { io } = dependencies;
    const asidePath = skillScratchPath(installPath, 'previous');
    await io.renameFile(installPath, asidePath);
    const moved = await io.inspectPath(asidePath);
    const stillOwn =
        status === 'linked'
            ? moved.kind === 'symlink' && pathState.kind === 'symlink' && moved.target === pathState.target
            : moved.kind === 'directory' && (await inspectSkillCopy(io, asidePath)) !== undefined;
    if (stillOwn) return asidePath;
    await io.renameFile(asidePath, installPath);
    throw new CliExit(`Skill path changed while it was being replaced and was left alone: ${installPath}`, 3, {
        code: 'CLI_SKILL_INSTALL_CONFLICT',
        safeDetails: { path: installPath, status: 'conflict' },
        nextStep: { action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] },
    });
}

/**
 * A fresh path beside the host's `skills/` directory, not inside it, so a staging or displaced copy that a
 * crash leaves behind is never discovered as a second skill.
 */
function skillScratchPath(installPath: string, purpose: 'staging' | 'previous'): string {
    return path.join(path.dirname(path.dirname(installPath)), `.modem-cli-skill-${purpose}-${randomUUID()}`);
}

/** Inspects one host's scope target without following unrelated symlinks. */
export async function inspectSkillInstallation(scope: SkillInstallScope, host: SkillHost, dependencies: CliCommandDependencies) {
    const installPath = resolveSkillInstallPath(scope, dependencies, host);
    if (installPath === undefined) return { path: null, status: 'unavailable' } as const;
    const state = await classifySkillInstallState(installPath, await dependencies.io.inspectPath(installPath), dependencies);
    return { path: installPath, ...state };
}

/**
 * Classifies one install path.
 *
 * On a real filesystem the installed link is matched by resolved target identity, not by normalized
 * link text — relative paths and alternate lexical spellings that denote the same directory count as
 * linked. In-memory test doubles fall back to lexical comparison because they have no inodes. A
 * directory is an own copy only when its marker is valid and its files still hash to what it records.
 */
async function classifySkillInstallState(
    installPath: string,
    state: CliPathState,
    dependencies: CliCommandDependencies,
): Promise<SkillInstallState> {
    if (state.kind === 'missing') return { status: 'missing' };
    if (state.kind === 'directory') return (await inspectSkillCopy(dependencies.io, installPath)) ?? { status: 'conflict' };
    if (state.kind !== 'symlink') return { status: 'conflict' };
    if (isProcessBackedCliIo(dependencies.io)) {
        return { status: (await pathsResolveToSameRealIdentity(installPath, MODEM_CLI_SKILL_PATH)) ? 'linked' : 'stale_link' };
    }
    const resolvedTarget = path.resolve(path.dirname(installPath), state.target);
    return { status: path.normalize(resolvedTarget) === path.normalize(MODEM_CLI_SKILL_PATH) ? 'linked' : 'stale_link' };
}

/** Resolves the install path, failing when a user scope has no HOME. */
function requireSkillInstallPath(scope: SkillInstallScope, host: SkillHost, dependencies: CliCommandDependencies): string {
    const installPath = resolveSkillInstallPath(scope, dependencies, host);
    if (installPath === undefined) {
        throw new CliExit('HOME is required for user-scoped skill installation', 3, { code: 'CLI_SKILL_HOME_REQUIRED' });
    }
    return installPath;
}

/** On a real filesystem, refuses an install path with a linked or junctioned parent beneath cwd or HOME. */
async function assertSkillPathAncestorsAreReal(
    installPath: string,
    scope: SkillInstallScope,
    dependencies: CliCommandDependencies,
): Promise<void> {
    if (!isProcessBackedCliIo(dependencies.io)) return;
    await assertNoSymlinkOrJunctionAncestors(installPath, { boundaryDirectory: skillInstallContainmentBoundary(scope, dependencies) });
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
