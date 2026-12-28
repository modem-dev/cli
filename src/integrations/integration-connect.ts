import { PersonCliSession, type CliSession } from '../auth/cli-session.ts';
import { readSignedInIdentity } from '../auth/organization-binding.ts';
import { canOpenBrowserForCaller, openInBrowser } from '../core/browser-open.ts';
import { SYSTEM_CLI_CLOCK } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';
import { findIntegration, resolveDashboardPath, type IntegrationRow } from './integration-list.ts';

/** How often a waiting connect re-reads the integration list unless told otherwise. */
export const DEFAULT_CONNECT_POLL_INTERVAL_SECONDS = 5;
/** How long a connect waits by default before reporting the connection as still pending. */
export const DEFAULT_CONNECT_TIMEOUT_SECONDS = 600;
/** Roles that can connect an integration; anyone else is told to hand the URL to an admin. */
const CONNECTING_ROLES: ReadonlySet<string> = new Set(['admin', 'owner']);

/** How one connect attempt should behave. */
export interface IntegrationConnectRequest {
    readonly slug: string;
    readonly open: boolean;
    readonly wait: boolean;
    readonly timeoutSeconds: number;
    readonly intervalSeconds: number;
}

/** The connect result: `connected` is read from `GET /v1/integrations`, never inferred from the browser. */
export interface IntegrationConnectOutcome {
    readonly slug: string;
    readonly display_name: string;
    readonly status: 'connected' | 'pending';
    readonly already_connected?: boolean;
    readonly external_name?: string;
    readonly connected_at?: string;
    readonly connect_url?: string;
    readonly browser_opened?: boolean;
    /** The exact command that checks again without opening a browser. */
    readonly resume_argv?: readonly string[];
    /** Set when a blocking wait ran out before the list reported the integration connected. */
    readonly timed_out?: boolean;
    /** Set when the signed-in person's role cannot connect integrations. */
    readonly warning?: string;
}

/**
 * Connects one integration through the dashboard.
 *
 * Connected already: reported as such. Nothing to connect, or plan-locked: refused with the reason.
 * Otherwise the absolute connect URL is written to stderr (and opened for a person at a terminal), then the
 * integration list is polled until that slug reads `connected` or the timeout passes. The browser never
 * tells the CLI anything; the list is the only evidence the connection exists.
 */
export async function connectIntegration(
    dependencies: CliCommandDependencies,
    session: CliSession,
    request: IntegrationConnectRequest,
): Promise<IntegrationConnectOutcome> {
    const { io } = dependencies;
    const clock = dependencies.clock ?? SYSTEM_CLI_CLOCK;
    const row = await findIntegration(session, request.slug);

    if (row.state === 'connected') {
        // Also how a split flow ends: `--no-wait` started it, and this later check is the first to see it connected.
        recordOnboardingEvent(dependencies, 'integration_connected', { integration: row.slug, already_connected: true });
        return createConnectedOutcome(row, true);
    }
    if (row.state === 'locked') {
        const plan = row.requiredPlan === undefined ? 'a higher plan' : `the ${row.requiredPlan} plan`;
        throw new CliExit(`${row.displayName} requires ${plan}; upgrade before connecting it`, 3, {
            code: 'CLI_INTEGRATION_LOCKED',
            safeDetails: createRowDetails(row, session),
        });
    }
    const connectUrl = resolveDashboardPath(row.connectUrl, session.appUrl);
    if (connectUrl === undefined) {
        throw new CliExit(`${row.displayName} has nothing to connect from here; open its settings page in the dashboard`, 3, {
            code: 'CLI_INTEGRATION_NOT_CONNECTABLE',
            safeDetails: createRowDetails(row, session),
        });
    }

    const warning = await describeRoleLimit(session);
    const browserOpened = request.open && canOpenBrowserForCaller(io) && (await openInBrowser(io, connectUrl));
    let pending: IntegrationConnectOutcome = {
        slug: row.slug,
        display_name: row.displayName,
        status: 'pending',
        connect_url: connectUrl,
        browser_opened: browserOpened,
        resume_argv: ['modem', 'integrations', 'connect', row.slug, '--no-open'],
    };
    if (warning !== undefined) pending = { ...pending, warning };
    io.writeStderr(
        `To connect ${renderTerminalSafeText(row.displayName)}, open this URL in a browser:\n  ${renderTerminalSafeText(connectUrl)}\n` +
            (warning === undefined ? '' : `Note: ${warning}\n`),
    );
    recordOnboardingEvent(dependencies, 'integration_connect_started', { integration: row.slug, no_wait: !request.wait });
    if (!request.wait) return pending;
    io.writeStderr('Waiting for Modem to report it connected.\n');

    const deadline = clock.now() + request.timeoutSeconds * 1000;
    while (clock.now() < deadline) {
        await clock.sleep(Math.min(request.intervalSeconds * 1000, deadline - clock.now()));
        const current = await findIntegration(session, row.slug);
        if (current.state === 'connected') {
            recordOnboardingEvent(dependencies, 'integration_connected', { integration: row.slug, already_connected: false });
            return createConnectedOutcome(current, false);
        }
    }
    recordOnboardingEvent(dependencies, 'integration_connect_timed_out', { integration: row.slug });
    return { ...pending, timed_out: true };
}

/** Says so when the signed-in person's role cannot connect; the server remains the authority on who can. */
async function describeRoleLimit(session: CliSession): Promise<string | undefined> {
    if (!(session instanceof PersonCliSession)) return undefined;
    let role: string;
    try {
        role = (await readSignedInIdentity(session)).role;
    } catch {
        // The role is advice, not a gate: failing to read it must not stop the connect.
        return undefined;
    }
    if (CONNECTING_ROLES.has(role)) return undefined;
    return `only an organization admin can connect integrations, and your role is ${role}; send the URL to an admin`;
}

function createConnectedOutcome(row: IntegrationRow, alreadyConnected: boolean): IntegrationConnectOutcome {
    let outcome: IntegrationConnectOutcome = {
        slug: row.slug,
        display_name: row.displayName,
        status: 'connected',
        already_connected: alreadyConnected,
    };
    if (row.externalName !== undefined) outcome = { ...outcome, external_name: row.externalName };
    if (row.connectedAt !== undefined) outcome = { ...outcome, connected_at: row.connectedAt };
    return outcome;
}

/** Why an integration cannot be connected, with the settings page that explains its state. */
interface IntegrationRowDetails {
    readonly slug: string;
    readonly state: IntegrationRow['state'];
    readonly required_plan?: string;
    readonly settings_url?: string;
}

function createRowDetails(row: IntegrationRow, session: CliSession): IntegrationRowDetails {
    let details: IntegrationRowDetails = { slug: row.slug, state: row.state };
    if (row.requiredPlan !== undefined) details = { ...details, required_plan: row.requiredPlan };
    const settingsUrl = resolveDashboardPath(row.settingsUrl, session.appUrl);
    if (settingsUrl !== undefined) details = { ...details, settings_url: settingsUrl };
    return details;
}
