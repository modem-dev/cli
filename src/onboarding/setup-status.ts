import { resolveModemOrigins } from '../auth/cli-config.ts';
import { MODEM_API_KEY_ENVIRONMENT_VARIABLE, PersonCliSession, resolveCliSession, type CliSession } from '../auth/cli-session.ts';
import { readSignedInIdentity, resolveCredentialOrganization } from '../auth/organization-binding.ts';
import { pinProfileInProse, type ArgvPinner } from '../auth/profile-argv.ts';
import { DEFAULT_PROFILE_NAME, getActiveProfile } from '../auth/profile-context.ts';
import { inspectSkillInstallation, type SkillHost, type SkillInstallScope } from '../commands/skill-command.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { listIntegrations } from '../integrations/integration-list.ts';
import { inspectMcpHost, listMcpHostScopes, mcpHosts, type McpHost, type McpInstallScope } from '../mcp/host-config.ts';
import { withModemMcp } from '../mcp/mcp-session.ts';
import { chooseMarks, type Marks } from '../output/marks.ts';
import { foldList, renderArgv } from '../output/text-render.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';

const SKILL_HOSTS: readonly SkillHost[] = ['agents', 'claude', 'codex', 'cursor', 'gemini'];
const SCOPES: readonly ['project', 'user'] = ['project', 'user'];

/** What `ask` and `mcp` fail with when the credential the API accepts is not good enough for the MCP server. */
const CREDENTIAL_REFUSAL_CODES: ReadonlySet<string> = new Set([
    'CLI_MCP_CREDENTIAL_REFUSED',
    'CLI_AUTH_REQUIRED',
    'CLI_SIGN_IN_REFUSED',
    'CLI_ORGANIZATION_REQUIRED',
    'CLI_ORGANIZATION_CHANGED',
]);

/** One thing still to do, in the order it should be done. */
export interface SetupNextStep {
    readonly step:
        | 'sign_in'
        | 'replace_api_key'
        | 'connect_integration'
        | 'install_skill'
        | 'update_skill'
        | 'resolve_skill_conflict'
        | 'check_again';
    /** What to do, including anything a person has to do by hand before running the command. */
    readonly detail: string;
    /** The command that does it, or that continues once the manual part of `detail` is done. */
    readonly argv: readonly string[];
}

/** One skill path that holds something: the bundled skill, or what stands in its place. */
export interface SetupSkillInstallation {
    readonly host: SkillHost;
    readonly scope: SkillInstallScope;
    readonly path: string;
    /** `stale_link` leads somewhere other than the bundled skill; `conflict` is a file or directory this CLI did not write. */
    readonly state: 'linked' | 'copied' | 'outdated' | 'stale_link' | 'conflict';
    /** The CLI version that wrote a copy. */
    readonly version?: string;
}

/** Where setup stands. Every section reports a state rather than failing, so one broken part does not hide the rest. */
export interface SetupStatus {
    /**
     * True when a credential works, at least one integration is connected in its organization, and the MCP server
     * did not refuse the credential.
     */
    readonly ready: boolean;
    readonly cli_version: string;
    /** The active profile, present only when it is not `default`. */
    readonly profile?: string;
    readonly auth: {
        readonly state: 'signed_in' | 'api_key' | 'signed_out' | 'error';
        readonly person?: { readonly email: string; readonly name: string };
        /** The stable error code when the credential could not be used. */
        readonly code?: string;
        readonly message?: string;
    };
    /** The credential's organization: the one the person chose when they signed in, or the API key's. */
    readonly organization: {
        readonly state: 'selected' | 'unknown';
        readonly slug?: string;
        readonly name?: string;
    };
    readonly integrations: {
        readonly state: 'connected' | 'none_connected' | 'unknown';
        readonly connected: readonly string[];
        /** Integrations that can be connected now, by slug. */
        readonly connectable: readonly string[];
        readonly code?: string;
    };
    readonly mcp: {
        readonly url: string;
        /** `refused` when the server answered but does not accept this credential. */
        readonly state: 'reachable' | 'unreachable' | 'refused' | 'unknown';
        readonly tool_count?: number;
        readonly code?: string;
        /** Why the server refused the credential. */
        readonly message?: string;
        /** Hosts whose configuration registers the server. */
        readonly hosts: readonly { readonly host: McpHost; readonly scope: McpInstallScope; readonly path?: string }[];
    };
    /** Every skill path that is not empty: this CLI's link or copy (`outdated` with the `version` that wrote it), or something else. */
    readonly skill: readonly SetupSkillInstallation[];
    readonly next_steps: readonly SetupNextStep[];
}

/**
 * Reads the whole setup state: credential, organization, integrations, MCP reachability, skill and host
 * registration. It changes nothing.
 */
export async function collectSetupStatus(dependencies: CliCommandDependencies): Promise<SetupStatus> {
    const { io } = dependencies;
    const { mcpUrl } = resolveModemOrigins(io);
    const nextSteps: SetupNextStep[] = [];
    let auth: SetupStatus['auth'] = { state: 'signed_out' };
    let organization: SetupStatus['organization'] = { state: 'unknown' };
    let session: CliSession | undefined;

    try {
        const resolved = await resolveCliSession(dependencies);
        if (resolved instanceof PersonCliSession) {
            const identity = await readSignedInIdentity(resolved);
            auth = { state: 'signed_in', person: { email: identity.person.email, name: identity.person.name } };
            organization = { state: 'selected', slug: identity.organization.slug, name: identity.organization.name };
        } else {
            const identity = await resolveCredentialOrganization(resolved);
            auth = { state: 'api_key' };
            organization = { state: 'selected', slug: identity.organization.slug, name: identity.organization.name };
        }
        session = resolved;
    } catch (cause) {
        if (!(cause instanceof CliExit)) throw cause;
        // The message is prose this CLI wrote, carried as data: the command it names runs in this profile too.
        const message = pinProfileInProse(cause.message, getActiveProfile(io));
        if (cause.exitCode === 2) {
            auth = { state: 'signed_out', code: cause.code, message };
            nextSteps.push(createCredentialStep(io));
        } else {
            auth = { state: 'error', code: cause.code, message };
            nextSteps.push({ step: 'check_again', detail: 'Modem could not be reached; try again', argv: ['modem', 'status'] });
        }
    }

    let integrations: SetupStatus['integrations'] = { state: 'unknown', connected: [], connectable: [] };
    let mcpState: Pick<SetupStatus['mcp'], 'state' | 'tool_count' | 'code' | 'message'> = { state: 'unknown' };
    if (session !== undefined) {
        try {
            const rows = await listIntegrations(session);
            const connected = rows.filter((row) => row.state === 'connected').map((row) => row.slug);
            const connectable = rows.filter((row) => row.state !== 'connected' && row.connectUrl !== undefined).map((row) => row.slug);
            integrations = { state: connected.length > 0 ? 'connected' : 'none_connected', connected, connectable };
            const connectNext = connectable[0];
            if (connected.length === 0 && connectNext !== undefined) {
                nextSteps.push({
                    step: 'connect_integration',
                    detail: 'Connect a source of customer conversations',
                    argv: ['modem', 'integrations', 'connect', connectNext],
                });
            }
        } catch (cause) {
            if (!(cause instanceof CliExit)) throw cause;
            integrations = { ...integrations, code: cause.code };
            nextSteps.push({ step: 'check_again', detail: 'The integrations could not be read; try again', argv: ['modem', 'status'] });
        }
        try {
            const tools = await withModemMcp(dependencies, {}, (client) => client.listTools());
            mcpState = { state: 'reachable', tool_count: tools.length };
        } catch (cause) {
            if (!(cause instanceof CliExit)) throw cause;
            if (isCredentialRefusal(cause)) {
                mcpState = { state: 'refused', code: cause.code, message: pinProfileInProse(cause.message, getActiveProfile(io)) };
                const isApiKey = session.kind === 'api_key';
                nextSteps.push(
                    isApiKey
                        ? createCredentialStep(io)
                        : {
                              step: 'check_again',
                              detail: `The MCP server refused this credential (${cause.code}), so \`ask\` and \`mcp\` cannot work yet; check again later`,
                              argv: ['modem', 'status'],
                          },
                );
            } else mcpState = { state: 'unreachable', code: cause.code };
        }
    }

    // Each check above turns a failure into a state; being stopped is not a state of the setup.
    dependencies.signal?.throwIfAborted();
    const { skill, steps: skillSteps } = await collectSkillStatus(dependencies);
    nextSteps.push(...skillSteps);

    const hosts: { host: McpHost; scope: McpInstallScope; path?: string }[] = [];
    for (const host of mcpHosts) {
        for (const scope of listMcpHostScopes(host)) {
            try {
                const report = await inspectMcpHost(io, host, scope, mcpUrl);
                if (report.state === 'installed') hosts.push({ host, scope, path: report.path });
            } catch (cause) {
                // A configuration that cannot be located (no home directory for a user scope) is simply not registered.
                if (!(cause instanceof CliExit)) throw cause;
            }
        }
    }

    const status: SetupStatus = {
        ready: session !== undefined && integrations.state === 'connected' && mcpState.state !== 'refused',
        cli_version: MODEM_CLI_VERSION,
        auth,
        organization,
        integrations,
        mcp: { url: mcpUrl.toString(), ...mcpState, hosts },
        skill,
        next_steps: nextSteps,
    };
    const profile = getActiveProfile(io).name;
    return profile === DEFAULT_PROFILE_NAME ? status : { ...status, profile };
}

/** The step that repairs a refused credential. An API key takes precedence over a sign-in, so signing in would not help. */
function createCredentialStep(io: CliIo): SetupNextStep {
    if (!io.env[MODEM_API_KEY_ENVIRONMENT_VARIABLE]?.trim()) {
        return { step: 'sign_in', detail: 'Sign in to Modem', argv: ['modem', 'auth', 'login'] };
    }
    return {
        step: 'replace_api_key',
        detail: `Modem did not accept ${MODEM_API_KEY_ENVIRONMENT_VARIABLE}, which is used instead of any sign-in; unset or replace it, then check again`,
        argv: ['modem', 'status'],
    };
}

/** True when the MCP server, or the sign-in server asked for a token for it, turned the credential down. */
function isCredentialRefusal(failure: CliExit): boolean {
    return CREDENTIAL_REFUSAL_CODES.has(failure.code);
}

/** Reads every skill path, and says what to do about an outdated copy, a broken link, or no usable skill at all. */
async function collectSkillStatus(
    dependencies: CliCommandDependencies,
): Promise<{ readonly skill: readonly SetupSkillInstallation[]; readonly steps: readonly SetupNextStep[] }> {
    const skill: SetupSkillInstallation[] = [];
    const steps: SetupNextStep[] = [];
    const obstacles: SetupNextStep[] = [];
    const outdated: Record<SkillInstallScope, { readonly host: SkillHost; readonly version: string }[]> = { project: [], user: [] };
    for (const host of SKILL_HOSTS) {
        for (const scope of SCOPES) {
            const installation = await inspectSkillInstallation(scope, host, dependencies);
            if (installation.path === null || installation.status === 'missing') continue;
            const { path, version, status } = installation;
            const state = status === 'outdated_copy' ? 'outdated' : status;
            skill.push(version === undefined ? { host, scope, path, state } : { host, scope, path, state, version });
            // Reported, never rewritten here: only `skill install` changes an installed skill.
            const argv = ['modem', 'skill', 'install', '--scope', scope, '--host', host];
            if (state === 'outdated') {
                outdated[scope].push({ host, version: version ?? 'unknown' });
            } else if (installation.target_missing === true) {
                const detail = `Replace the Modem skill link for ${host} (${scope}), which points at nothing`;
                steps.push({ step: 'install_skill', detail, argv });
            } else if (state === 'stale_link' || state === 'conflict') {
                const what = state === 'stale_link' ? 'is a link to something else' : 'was not written by this CLI';
                const detail = `Optional: ${path} ${what}; move or delete it by hand, then install the Modem skill there`;
                obstacles.push({ step: 'resolve_skill_conflict', detail, argv });
            }
        }
    }
    // One command for every outdated copy in a scope, so a person pastes once.
    for (const scope of SCOPES) {
        const copies = outdated[scope];
        if (copies.length === 0) continue;
        const hosts = copies.map((copy) => copy.host);
        const versions = [...new Set(copies.map((copy) => copy.version))];
        const what = copies.length === 1 ? 'copy' : 'copies';
        const detail = `Update the Modem skill ${what} for ${hosts.join(', ')} (${scope}), written by CLI ${versions.join(', ')}`;
        steps.push({ step: 'update_skill', detail, argv: ['modem', 'skill', 'install', '--scope', scope, '--host', hosts.join(',')] });
    }
    if (skill.some(isUsableSkill)) return { skill, steps };
    if (steps.length > 0 || obstacles.length > 0) return { skill, steps: [...steps, ...obstacles] };
    const detail = 'Optional: install the Modem skill so your coding agent knows these commands';
    return {
        skill,
        steps: [{ step: 'install_skill', detail, argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'agents'] }],
    };
}

/** True for a path that holds the bundled skill, whatever version wrote it. */
function isUsableSkill(installation: SetupSkillInstallation): boolean {
    return installation.state === 'linked' || installation.state === 'copied' || installation.state === 'outdated';
}

/** The summary's renderer for this invocation, with the marks its platform's terminals can show. */
export function createSetupStatusRenderer(io: CliIo): (status: SetupStatus, pin: ArgvPinner) => string {
    const marks = chooseMarks(io.platform);
    return (status, pin) => renderSetupStatusText(status, pin, marks);
}

/** One part of the setup as the summary shows it. A `problem` is something wrong, not something left to do. */
interface SummaryRow {
    readonly state: 'done' | 'open' | 'problem';
    readonly label: string;
    /** One value, or a list folded between its items. */
    readonly value: readonly string[];
}

/** The summary is set as a page this wide, since stdout does not say how wide its reader is. */
const SUMMARY_COLUMNS = 80;

/**
 * Renders the setup summary for a terminal: a line per part with its mark, the labels in one column and the
 * values in the next, then what is left to do, each command on a line of its own.
 */
function renderSetupStatusText(status: SetupStatus, pin: ArgvPinner, marks: Marks): string {
    const lines = [status.ready ? 'Modem is set up.' : 'Modem setup is not finished.', ''];
    if (status.profile !== undefined) lines.push(`Profile: ${status.profile}`, '');
    const rows = listSummaryRows(status);
    const labelWidth = Math.max(...rows.map((row) => row.label.length));
    const indent = ' '.repeat(2 + marks.open.length + 1 + labelWidth + 2);
    for (const row of rows) {
        const [first = '', ...rest] = foldList(row.value, SUMMARY_COLUMNS - indent.length);
        lines.push(`  ${marks[row.state]} ${row.label.padEnd(labelWidth)}  ${first}`, ...rest.map((line) => `${indent}${line}`));
    }
    if (status.next_steps.length > 0) {
        lines.push('', 'Next:');
        for (const step of status.next_steps) lines.push(`  ${step.detail}`, `    ${renderArgv(step.argv)}`);
    } else if (status.ready) {
        lines.push('', `Try: ${renderArgv(pin(['modem', 'ask', 'What are customers asking about this week?']))}`);
    }
    return lines.join('\n');
}

function listSummaryRows(status: SetupStatus): SummaryRow[] {
    const isApiKeyRefused = status.next_steps.some((step) => step.step === 'replace_api_key');
    const usableSkills = status.skill.filter(isUsableSkill);
    return [
        {
            label: 'Sign-in',
            ...(status.auth.state === 'signed_in'
                ? { state: 'done', value: [`signed in as ${renderTerminalSafeText(status.auth.person?.email ?? '')}`] }
                : status.auth.state === 'api_key'
                  ? { state: 'done', value: ['authenticated with MODEM_API_KEY'] }
                  : status.auth.state === 'error'
                    ? { state: 'problem', value: [`could not be checked (${status.auth.code ?? 'error'})`] }
                    : isApiKeyRefused
                      ? { state: 'problem', value: ['MODEM_API_KEY was not accepted'] }
                      : { state: 'open', value: ['not signed in'] }),
        },
        {
            label: 'Organization',
            ...(status.organization.state === 'selected'
                ? {
                      state: 'done',
                      value: [renderTerminalSafeText(`${status.organization.name ?? ''} (${status.organization.slug ?? ''})`)],
                  }
                : { state: 'open', value: ['unknown'] }),
        },
        {
            label: 'Integrations',
            ...(status.integrations.state === 'connected'
                ? { state: 'done', value: status.integrations.connected.map((slug) => renderTerminalSafeText(slug)).sort() }
                : { state: 'open', value: [status.integrations.state === 'none_connected' ? 'none connected yet' : 'unknown'] }),
        },
        {
            label: 'MCP server',
            ...(status.mcp.state === 'reachable'
                ? { state: 'done', value: [`reachable, ${status.mcp.tool_count ?? 0} tools`] }
                : status.mcp.state === 'unreachable'
                  ? { state: 'problem', value: [`unreachable (${status.mcp.code ?? 'error'})`] }
                  : status.mcp.state === 'refused'
                    ? { state: 'problem', value: [`refused this credential (${status.mcp.code ?? 'error'})`] }
                    : { state: 'open', value: ['not checked'] }),
        },
        {
            label: 'MCP registered in',
            ...(status.mcp.hosts.length > 0
                ? { state: 'done', value: status.mcp.hosts.map((entry) => `${entry.host} (${entry.scope})`) }
                : { state: 'open', value: ['no coding agent (optional)'] }),
        },
        {
            label: 'Skill installed for',
            ...(usableSkills.length > 0
                ? { state: 'done', value: usableSkills.map(describeSkill) }
                : { state: 'open', value: ['no coding agent (optional)'] }),
        },
        ...status.skill
            .filter((entry) => !isUsableSkill(entry))
            .map((entry): SummaryRow => ({ state: 'problem', label: 'Skill not usable for', value: [describeSkill(entry)] })),
    ];
}

/** Names one skill path in the summary: its host and scope, and its state when that is not simply installed. */
function describeSkill({ host, scope, state }: SetupSkillInstallation): string {
    const note = state === 'linked' || state === 'copied' ? '' : `, ${state.replace('_', ' ')}`;
    return `${host} (${scope}${note})`;
}
