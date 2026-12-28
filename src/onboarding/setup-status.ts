import { resolveModemOrigins } from '../auth/cli-config.ts';
import { PersonCliSession, resolveCliSession, type CliSession } from '../auth/cli-session.ts';
import { readSignedInIdentity, resolveCredentialOrganization } from '../auth/organization-binding.ts';
import { pinProfileInProse, type ArgvPinner } from '../auth/profile-argv.ts';
import { DEFAULT_PROFILE_NAME, getActiveProfile } from '../auth/profile-context.ts';
import { inspectSkillInstallation, type SkillHost, type SkillInstallScope } from '../commands/skill-command.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { listIntegrations } from '../integrations/integration-list.ts';
import { inspectMcpHost, listMcpHostScopes, mcpHosts, type McpHost, type McpInstallScope } from '../mcp/host-config.ts';
import { connectToModemMcp } from '../mcp/mcp-session.ts';
import { renderArgv } from '../output/text-render.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';

const SKILL_HOSTS: readonly SkillHost[] = ['agents', 'claude', 'codex', 'cursor', 'gemini'];
const SCOPES: readonly ['project', 'user'] = ['project', 'user'];

/** One thing still to do, in the order it should be done. */
export interface SetupNextStep {
    readonly step: 'sign_in' | 'connect_integration' | 'install_skill' | 'update_skill' | 'check_again';
    readonly detail: string;
    /** The command that does it. */
    readonly argv: readonly string[];
}

/** One place the bundled skill is installed. */
export interface SetupSkillInstallation {
    readonly host: SkillHost;
    readonly scope: SkillInstallScope;
    readonly path: string;
    readonly state: 'linked' | 'copied' | 'outdated';
    /** The CLI version that wrote a copy. */
    readonly version?: string;
}

/** Where setup stands. Every section reports a state rather than failing, so one broken part does not hide the rest. */
export interface SetupStatus {
    /** True when a credential works and at least one integration is connected in its organization. */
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
        readonly state: 'reachable' | 'unreachable' | 'unknown';
        readonly tool_count?: number;
        readonly code?: string;
        /** Hosts whose configuration registers the server. */
        readonly hosts: readonly { readonly host: McpHost; readonly scope: McpInstallScope; readonly path?: string }[];
    };
    /** Places the skill is installed: this CLI's link, its current copy, or a copy an older CLI wrote (`outdated`, with that `version`). */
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
            nextSteps.push({ step: 'sign_in', detail: 'Sign in to Modem', argv: ['modem', 'auth', 'login'] });
        } else {
            auth = { state: 'error', code: cause.code, message };
            nextSteps.push({ step: 'check_again', detail: 'Modem could not be reached; try again', argv: ['modem', 'status'] });
        }
    }

    let integrations: SetupStatus['integrations'] = { state: 'unknown', connected: [], connectable: [] };
    let mcpState: Pick<SetupStatus['mcp'], 'state' | 'tool_count' | 'code'> = { state: 'unknown' };
    if (session !== undefined) {
        try {
            const rows = await listIntegrations(session);
            const connected = rows.filter((row) => row.state === 'connected').map((row) => row.slug);
            const connectable = rows.filter((row) => row.state !== 'connected' && row.connectUrl !== undefined).map((row) => row.slug);
            integrations = { state: connected.length > 0 ? 'connected' : 'none_connected', connected, connectable };
            if (connected.length === 0) {
                nextSteps.push({
                    step: 'connect_integration',
                    detail: 'Connect a source of customer conversations',
                    argv: ['modem', 'integrations', 'connect', connectable[0] ?? '<slug>'],
                });
            }
        } catch (cause) {
            if (!(cause instanceof CliExit)) throw cause;
            integrations = { ...integrations, code: cause.code };
        }
        try {
            const { client } = await connectToModemMcp(dependencies);
            const tools = await client.listTools();
            await client.close();
            mcpState = { state: 'reachable', tool_count: tools.length };
        } catch (cause) {
            if (!(cause instanceof CliExit)) throw cause;
            mcpState = { state: 'unreachable', code: cause.code };
        }
    }

    const skill: SetupSkillInstallation[] = [];
    for (const host of SKILL_HOSTS) {
        for (const scope of SCOPES) {
            const installation = await inspectSkillInstallation(scope, host, dependencies);
            if (installation.path === null) continue;
            const { path, version } = installation;
            if (installation.status === 'linked') skill.push({ host, scope, path, state: 'linked' });
            if (installation.status === 'copied') skill.push({ host, scope, path, state: 'copied', version });
            if (installation.status !== 'outdated_copy') continue;
            skill.push({ host, scope, path, state: 'outdated', version });
            // Reported, never rewritten here: only `skill install` changes an installed skill.
            nextSteps.push({
                step: 'update_skill',
                detail: `Update the Modem skill copy for ${host} (${scope}), written by CLI ${version ?? 'unknown'}`,
                argv: ['modem', 'skill', 'install', '--scope', scope, '--host', host],
            });
        }
    }
    if (skill.length === 0) {
        nextSteps.push({
            step: 'install_skill',
            detail: 'Optional: install the Modem skill so your coding agent knows these commands',
            argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'agents'],
        });
    }

    const hosts: { host: McpHost; scope: McpInstallScope; path?: string }[] = [];
    for (const host of mcpHosts) {
        for (const scope of listMcpHostScopes(host)) {
            try {
                const report = await inspectMcpHost(io, host, scope, mcpUrl);
                if (report.state === 'installed') hosts.push({ host, scope, path: report.path });
            } catch (cause) {
                // A configuration that cannot be located (no HOME for a user scope) is simply not registered.
                if (!(cause instanceof CliExit)) throw cause;
            }
        }
    }

    const status: SetupStatus = {
        ready: session !== undefined && integrations.state === 'connected',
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

/** Renders the setup summary for a terminal: one line per part, then what is left to do. */
export function renderSetupStatusText(status: SetupStatus, pin: ArgvPinner = (argv) => argv): string {
    const mark = (done: boolean): string => (done ? '[x]' : '[ ]');
    const lines = [status.ready ? 'Modem is set up.' : 'Modem setup is not finished.', ''];
    if (status.profile !== undefined) lines.push(`Profile: ${status.profile}`, '');
    const who =
        status.auth.state === 'signed_in'
            ? `signed in as ${status.auth.person?.email ?? ''}`
            : status.auth.state === 'api_key'
              ? 'authenticated with MODEM_API_KEY'
              : status.auth.state === 'error'
                ? `could not be checked (${status.auth.code ?? 'error'})`
                : 'not signed in';
    lines.push(`${mark(status.auth.state === 'signed_in' || status.auth.state === 'api_key')} Sign-in: ${who}`);
    const organization =
        status.organization.state === 'selected'
            ? `${status.organization.name ?? ''} (${status.organization.slug ?? ''})`
            : status.organization.state.replace('_', ' ');
    lines.push(`${mark(status.organization.state === 'selected')} Organization: ${organization}`);
    const integrations =
        status.integrations.state === 'connected'
            ? status.integrations.connected.join(', ')
            : status.integrations.state === 'none_connected'
              ? 'none connected yet'
              : 'unknown';
    lines.push(`${mark(status.integrations.state === 'connected')} Integrations: ${integrations}`);
    const mcp =
        status.mcp.state === 'reachable'
            ? `reachable, ${status.mcp.tool_count ?? 0} tools`
            : status.mcp.state === 'unreachable'
              ? `unreachable (${status.mcp.code ?? 'error'})`
              : 'not checked';
    lines.push(`${mark(status.mcp.state === 'reachable')} MCP server: ${mcp}`);
    lines.push(
        `${mark(status.mcp.hosts.length > 0)} MCP registered in: ${status.mcp.hosts.map((entry) => `${entry.host} (${entry.scope})`).join(', ') || 'no coding agent (optional)'}`,
    );
    lines.push(
        `${mark(status.skill.length > 0)} Skill installed for: ${status.skill.map((entry) => `${entry.host} (${entry.scope}${entry.state === 'outdated' ? ', outdated' : ''})`).join(', ') || 'no coding agent (optional)'}`,
    );
    if (status.next_steps.length > 0) {
        lines.push('', 'Next:');
        for (const step of status.next_steps) {
            lines.push(`  ${step.detail}: ${renderArgv(step.argv)}`);
        }
    } else if (status.ready) {
        lines.push('', `Try: ${renderArgv(pin(['modem', 'ask', 'What are customers asking about this week?']))}`);
    }
    return lines.join('\n');
}
