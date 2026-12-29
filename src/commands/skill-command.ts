import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { type Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { canAskPerson } from '../core/agent-environment.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAppliedLocalStateOutputFailure, createMissingInput } from '../core/cli-errors.ts';
import type { CliPathState } from '../core/cli-io.ts';
import { requireHomeDirectory, resolveHomeDirectory } from '../core/home-directory.ts';
import { nameCodingAgent } from '../onboarding/agent-names.ts';
import { writeCommandPayload } from '../output/command-output.ts';
import { renderMarkedRows, type MarkedRow } from '../output/marked-rows.ts';
import { chooseMarks } from '../output/marks.ts';
import { addCommandOutputOptions, type CommandOutputOptions } from '../output/output-options.ts';
import { MODEM_CLI_SKILL_PATH, MODEM_CLI_VERSION } from '../package-assets.ts';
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

/** How `skill status` words each state for a person. */
const SKILL_STATUS_WORDS: Readonly<Record<SkillInstallStatus, string>> = {
    missing: 'not installed',
    copied: 'installed',
    linked: 'linked',
    outdated_copy: 'outdated',
    stale_link: 'a link to something else',
    conflict: 'something else is at that path',
};

/** How `skill install` puts the skill in place: a copy of the bundled files (the default) or a link to them. */
export type SkillInstallMethod = 'copy' | 'link';

interface SkillInstallOptions extends CommandOutputOptions {
    /** Left out only by a person at a terminal, who is then asked which coding agents to install for. */
    readonly scope?: SkillInstallScope;
    /** One host, or several from a comma-separated `--host`, each named once. */
    readonly host?: readonly SkillHost[];
    readonly link?: boolean;
}

interface SkillUninstallOptions extends CommandOutputOptions {
    readonly scope: SkillInstallScope;
    readonly host: SkillHost;
}

/**
 * Asks a person at a terminal which coding agents to install the skill for, and installs it. Passed in, because
 * the setup step that does it is built on this module's own install.
 */
type AskWhichAgents = (dependencies: CliCommandDependencies) => Promise<void>;

/** Registers canonical skill path, installation status, and safe copy or link installation commands. */
export function registerSkillCommand(program: Command, dependencies: CliCommandDependencies, askWhichAgents: AskWhichAgents): void {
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
        await writeCommandPayload(dependencies.io, {
            payload: { path: MODEM_CLI_SKILL_PATH },
            meta: { operation_id: 'skill.path' },
            format: options.format,
            jq: options.jq,
        });
    });

    addCommandOutputOptions(skill.command('status').description('Report project and user skill installation state')).action(
        async (options: CommandOutputOptions) => {
            await writeCommandPayload(dependencies.io, {
                payload: await createSkillStatusReport(dependencies),
                renderText: (report) =>
                    [
                        'Modem skill',
                        '',
                        ...renderMarkedRows(listSkillStatusRows(report.hosts), chooseMarks(dependencies.io.platform)),
                        '',
                        `Bundled with this CLI: ${report.canonical_path}`,
                    ].join('\n'),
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
            .option('--scope <scope>', 'project or user; required unless a person at a terminal leaves out --host too', parseSkillScope)
            .option('--host <hosts>', 'agents (the default), claude, codex, cursor, or gemini; several with commas', parseSkillHosts)
            .option('--link', 'link to the bundled skill instead of copying it; the link breaks when the package moves'),
    ).action(async (options: SkillInstallOptions) => {
        await runSkillInstallCommand(options, dependencies, askWhichAgents);
    });

    addCommandOutputOptions(
        skill
            .command('uninstall')
            .description('Remove the copy or link `skill install` created; anything else at that path is left alone')
            .requiredOption('--scope <scope>', 'project or user', parseSkillScope)
            .option('--host <host>', 'agents, claude, codex, cursor, or gemini', parseSkillHost, DEFAULT_SKILL_HOST),
    ).action(async (options: SkillUninstallOptions) => {
        const payload = await uninstallBundledSkill(options.scope, options.host, dependencies);
        try {
            await writeCommandPayload(dependencies.io, {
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
 * link somewhere else and `conflict` anything else. Neither is ever removed by `uninstall`, and only a
 * `stale_link` whose target no longer exists is replaced by `install`.
 */
export type SkillInstallStatus = 'missing' | 'linked' | 'copied' | 'outdated_copy' | 'stale_link' | 'conflict';

/** A classified install path; `version` is the CLI version that wrote an own copy. */
interface SkillInstallState {
    readonly status: SkillInstallStatus;
    readonly version?: string;
    /** Set on a `stale_link` that points at nothing, which `skill install` replaces. */
    readonly target_missing?: true;
}

/** The states `skill install` may replace: this CLI's own link or copy, or a link that points at nothing. */
type ReplaceableSkillStatus = 'linked' | 'copied' | 'outdated_copy' | 'stale_link';

/** What installing the bundled skill did. */
export interface SkillInstallResult {
    /** False when the skill was already in place this way and current. */
    readonly installed: boolean;
    readonly status: 'linked' | 'copied';
    /** What was at the path before: nothing, or the link or copy that was replaced. */
    readonly previous_status: 'missing' | ReplaceableSkillStatus;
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
async function uninstallBundledSkill(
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
        const asidePath = await displaceSkill(installPath, pathState, status, dependencies);
        await dependencies.io.removeDirectory(asidePath);
    }
    return { removed: true, status: 'missing', host, path: installPath };
}

type SkillInstallation = Awaited<ReturnType<typeof inspectSkillInstallation>>;

/** One row per coding agent: where it has the skill, and whether a copy there needs attention. */
function listSkillStatusRows(hosts: Readonly<Record<string, Readonly<Record<SkillInstallScope, SkillInstallation>>>>): MarkedRow[] {
    // Named agents first, as the setup lists them; the shared folder other agents read comes last.
    return [...skillHosts.filter((host) => host !== 'agents'), 'agents' as const].map((host): MarkedRow => {
        const found = (['user', 'project'] as const).flatMap((scope) => {
            const installation = hosts[host]?.[scope];
            if (installation === undefined || installation.status === 'missing' || installation.status === 'unavailable') return [];
            return [{ scope, status: installation.status }];
        });
        const label = nameCodingAgent(host);
        if (found.length === 0) return { state: 'open', label, value: ['not installed'] };
        const isCurrent = (status: SkillInstallStatus): boolean => status === 'copied' || status === 'linked';
        return {
            state: found.every((entry) => isCurrent(entry.status)) ? 'done' : 'problem',
            label,
            value: found.map((entry) => `${entry.scope}: ${SKILL_STATUS_WORDS[entry.status]}`),
        };
    });
}

/** Returns the canonical skill location and every host's state; `installations` repeats the default host under a stable name. */
async function createSkillStatusReport(dependencies: CliCommandDependencies) {
    const hosts = Object.fromEntries(
        await Promise.all(
            skillHosts.map(async (host) => {
                const installations = {
                    project: await inspectSkillInstallation('project', host, dependencies),
                    user: await inspectSkillInstallation('user', host, dependencies),
                };
                return [host, installations] as const;
            }),
        ),
    );
    return {
        canonical_path: MODEM_CLI_SKILL_PATH,
        installations: hosts[DEFAULT_SKILL_HOST],
        hosts,
    };
}

/** Runs `skill install` and writes its result; a result that cannot be written still reports what changed. */
async function runSkillInstallCommand(
    options: SkillInstallOptions,
    dependencies: CliCommandDependencies,
    askWhichAgents: AskWhichAgents,
): Promise<void> {
    if (options.scope === undefined) {
        // Never a default scope: it would write into whatever directory the command ran in.
        if (options.host !== undefined || options.link === true || !canAskPerson(dependencies.io, options.format)) {
            throw createMissingInput("required option '--scope <scope>' not specified", 'option', ['modem', 'skill', 'install', '--help']);
        }
        await askWhichAgents(dependencies);
        return;
    }
    const results: SkillInstallResult[] = [];
    for (const host of options.host ?? [DEFAULT_SKILL_HOST]) {
        results.push(await installBundledSkill(options.scope, host, options.link === true ? 'link' : 'copy', dependencies));
    }
    const [first] = results;
    // One host keeps the result it always had. Several are listed, in the order they were named.
    const payload = results.length === 1 && first !== undefined ? first : { installations: results };
    try {
        await writeCommandPayload(dependencies.io, {
            payload,
            meta: { operation_id: 'skill.install' },
            format: options.format,
            jq: options.jq,
        });
    } catch (cause) {
        const applied = results.find((result) => result.installed);
        if (applied === undefined) throw cause;
        throw createAppliedLocalStateOutputFailure(cause, {
            local_state_outcome: 'applied',
            skill_state: applied.status,
            path: applied.path,
        });
    }
}

/**
 * Installs the bundled skill for one host and scope as a copy or a link, and is idempotent.
 *
 * Only this CLI's own link or copy, or a link that points at nothing, is ever replaced; it is first moved
 * aside and checked again, so a concurrent substitution is put back rather than deleted. A real file, a
 * directory this CLI did not write, or a link to something else that exists is refused: deleting it to install
 * a skill would be destructive well beyond what this command was asked to do. Linked parent directories are
 * followed, because the person chose where their agent's directory lives.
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
    const { status, target_missing: targetMissing } = await classifySkillInstallState(installPath, pathState, dependencies);
    if (status === 'conflict') {
        throw new CliExit(`Skill install target already exists and was not replaced: ${installPath}`, 3, {
            code: 'CLI_SKILL_INSTALL_CONFLICT',
            safeDetails: { path: installPath, status },
            nextStep: { action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] },
        });
    }
    if (status === 'stale_link' && targetMissing !== true) {
        throw new CliExit(`Skill path is a link to something else and was not replaced: ${installPath}`, 3, {
            code: 'CLI_SKILL_STALE_LINK_REPAIR_REFUSED',
            safeDetails: { path: installPath, status, previous_target: pathState.kind === 'symlink' ? pathState.target : undefined },
            nextStep: { action: 'inspect_skill_status', argv: ['modem', 'skill', 'status', '--json'] },
        });
    }

    const wanted = method === 'link' ? 'linked' : 'copied';
    if (status !== wanted) {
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
        status: wanted,
        previous_status: status,
        host,
        path: installPath,
        canonical_path: MODEM_CLI_SKILL_PATH,
    };
    return method === 'copy' ? { ...result, version: MODEM_CLI_VERSION } : result;
}

/**
 * Puts a new link or copy at the install path. A link or copy already there is moved aside first and
 * removed only once the new one is in place; if placing fails, it is moved back.
 */
async function putSkillInPlace(
    installPath: string,
    pathState: CliPathState,
    status: 'missing' | ReplaceableSkillStatus,
    place: () => Promise<void>,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const { io } = dependencies;
    if (status === 'missing') {
        await place();
        return;
    }
    const asidePath = await displaceSkill(installPath, pathState, status, dependencies);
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
    if (status === 'linked' || status === 'stale_link') await io.removeDirectoryLink(asidePath);
    else await io.removeDirectory(asidePath);
}

/**
 * Moves a replaceable link or copy from the install path to a scratch path, then checks that what moved is
 * still what was classified: the same link text, or a copy that still carries a valid marker. Anything else
 * was substituted in between, so it is moved back and the install path is refused.
 */
async function displaceSkill(
    installPath: string,
    pathState: CliPathState,
    status: ReplaceableSkillStatus,
    dependencies: CliCommandDependencies,
): Promise<string> {
    const { io } = dependencies;
    const asidePath = skillScratchPath(installPath, 'previous');
    await io.renameFile(installPath, asidePath);
    const moved = await io.inspectPath(asidePath);
    const unchanged =
        status === 'linked' || status === 'stale_link'
            ? moved.kind === 'symlink' && pathState.kind === 'symlink' && moved.target === pathState.target
            : moved.kind === 'directory' && (await inspectSkillCopy(io, asidePath)) !== undefined;
    if (unchanged) return asidePath;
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
    // A path that cannot be inspected (a parent that is a file, or is not readable) is blocked by something not ours.
    const pathState = await dependencies.io.inspectPath(installPath).catch((): CliPathState => ({ kind: 'other' }));
    const state = await classifySkillInstallState(installPath, pathState, dependencies);
    return { path: installPath, ...state };
}

/**
 * Classifies one install path.
 *
 * A link counts as this CLI's when it leads to the bundled skill, however its text spells the path. A directory
 * is an own copy only when its marker is valid and its files still hash to what it records.
 */
async function classifySkillInstallState(
    installPath: string,
    state: CliPathState,
    { io }: CliCommandDependencies,
): Promise<SkillInstallState> {
    if (state.kind === 'missing') return { status: 'missing' };
    if (state.kind === 'directory') return (await inspectSkillCopy(io, installPath)) ?? { status: 'conflict' };
    if (state.kind !== 'symlink') return { status: 'conflict' };
    if (path.resolve(path.dirname(installPath), state.target) === MODEM_CLI_SKILL_PATH) return { status: 'linked' };
    try {
        const target = await io.realPath(installPath);
        if (target === undefined) return { status: 'stale_link', target_missing: true };
        return { status: target === (await io.realPath(MODEM_CLI_SKILL_PATH)) ? 'linked' : 'stale_link' };
    } catch {
        // A link that cannot be followed is left alone, like one to something else.
        return { status: 'stale_link' };
    }
}

/** Resolves the install path, failing when a user scope has no home directory. */
function requireSkillInstallPath(scope: SkillInstallScope, host: SkillHost, { io }: CliCommandDependencies): string {
    const root =
        scope === 'project'
            ? io.cwd()
            : requireHomeDirectory(io, 'A home directory is required for user-scoped skill installation; set HOME');
    return createSkillInstallPath(root, host);
}

/** Resolves one host's project or user installation path, or `undefined` when a user scope has no home directory. */
function resolveSkillInstallPath(
    scope: SkillInstallScope,
    { io }: CliCommandDependencies,
    host: SkillHost = DEFAULT_SKILL_HOST,
): string | undefined {
    const root = scope === 'project' ? io.cwd() : resolveHomeDirectory(io);
    return root === undefined ? undefined : createSkillInstallPath(root, host);
}

/** Where `host` looks for this skill under a project or home directory. */
function createSkillInstallPath(root: string, host: SkillHost): string {
    return path.join(root, skillHostDirectoryNames[host], 'skills', 'modem-cli');
}

/** Validates the two portable installation scopes. */
function parseSkillScope(value: string): SkillInstallScope {
    if (value === 'project' || value === 'user') return value;
    throw new InvalidArgumentError('scope must be project or user');
}

/** Reads `--host` for install: one host, or several separated by commas, each kept once. */
function parseSkillHosts(value: string): readonly SkillHost[] {
    return [...new Set(value.split(',').map((host) => parseSkillHost(host.trim())))];
}

/** Validates common agent hosts that discover filesystem-installed skills. */
function parseSkillHost(value: string): SkillHost {
    const result = skillHostSchema.safeParse(value);
    if (result.success) return result.data;
    throw new InvalidArgumentError('host must be agents, claude, codex, cursor, or gemini');
}
