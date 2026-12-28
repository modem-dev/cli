import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { readPrivateRecord, resolveModemHomePath, writePrivateRecord } from '../auth/credential-store.ts';
import { detectAgentHost } from '../core/agent-environment.ts';
import { SYSTEM_CLI_CLOCK } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import type { CliIo } from '../core/cli-io.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';

/**
 * Onboarding funnel telemetry: one small event per setup step, so Modem can see where setup stalls.
 *
 * What is sent is deliberately narrow. An event carries a random per-setup `run_id`, the event name, the CLI
 * version, the OS, the coding agent (when one is detected), and properties drawn from a closed schema: an
 * integration slug, a host name, an error code, booleans and counts. There is no field that could hold an
 * email, a name, an organization name, a URL, a path, or free text, and anything outside the schema drops
 * the whole event. No credential is ever sent: access tokens live only in the memory of the command that
 * minted them, and an API key turns telemetry off.
 *
 * Only the onboarding commands call this. It never changes a command's output or exit code: events are sent
 * while the command works, each bounded by {@link TELEMETRY_REQUEST_TIMEOUT_MS}, and the first failure stops
 * further events for the rest of the invocation.
 */

/** The closed list of events; the server ignores any other name. */
export const onboardingEvents = [
    'init_started',
    'login_started',
    'login_completed',
    'login_failed',
    'integration_connect_started',
    'integration_connected',
    'integration_connect_timed_out',
    'mcp_installed',
    'skill_installed',
    'setup_completed',
] as const;
/** One step of the setup journey. */
export type OnboardingEvent = (typeof onboardingEvents)[number];

/** Setting this to `0` (or `false`, `off`, `no`) turns telemetry off. */
export const TELEMETRY_ENVIRONMENT_VARIABLE = 'MODEM_TELEMETRY';
/** The cross-tool opt-out; any value other than empty, `0` or `false` turns telemetry off. */
export const DO_NOT_TRACK_ENVIRONMENT_VARIABLE = 'DO_NOT_TRACK';

/** Longest one event may take; past it the request is abandoned and telemetry stops for this invocation. */
const TELEMETRY_REQUEST_TIMEOUT_MS = 1500;
/** A setup left unfinished this long is a new journey the next time a setup command runs. */
const RUN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TELEMETRY_STATE_FILE_NAME = 'telemetry.json';
const TELEMETRY_OFF_VALUES: ReadonlySet<string> = new Set(['0', 'false', 'off', 'no']);

/** Shown once, on stderr, the first time an event is about to be sent. */
export const TELEMETRY_NOTICE =
    'Modem records setup progress to improve onboarding: which setup step ran, the CLI version, your OS and coding agent, ' +
    'and the integration or agent a step was for. ' +
    'No command input, output, names or file paths are sent. Turn it off with MODEM_TELEMETRY=0 or DO_NOT_TRACK=1.\n';

/** The agent names the server accepts in `properties.host`; it drops an event naming any other. */
const telemetryHosts = ['claude', 'cursor', 'codex', 'gemini'] as const;

/** The agent to report for a skill or MCP registration, or undefined for a target the server has no name for. */
export function toTelemetryHost(host: string): (typeof telemetryHosts)[number] | undefined {
    return telemetryHosts.find((known) => known === host);
}

const propertiesSchema = z.strictObject({
    /** Integration slug, as the integration list names it. */
    integration: z
        .string()
        .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)
        .optional(),
    /** The coding agent a skill or MCP registration was for. */
    host: z.enum(telemetryHosts).optional(),
    /** A stable CLI error code, never a message. */
    code: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,63}$/u)
        .optional(),
    interactive: z.boolean().optional(),
    no_wait: z.boolean().optional(),
    resumed: z.boolean().optional(),
    already_connected: z.boolean().optional(),
    user_scope: z.boolean().optional(),
    connected_count: z.number().int().min(0).max(10_000).optional(),
});
/** Everything an event may say beyond its name: identifiers from closed sets, booleans and counts. */
export type OnboardingEventProperties = z.input<typeof propertiesSchema>;

const telemetryStateSchema = z.strictObject({
    notice_shown: z.boolean(),
    run_id: z.uuid().optional(),
    run_started_at: z.number().int().optional(),
});
type TelemetryState = z.infer<typeof telemetryStateSchema>;

/** Events still being sent for one invocation, and whether an earlier one already failed. */
interface InvocationTelemetry {
    queue: Promise<void>;
    stopped: boolean;
}
const invocations = new WeakMap<CliIo, InvocationTelemetry>();

/** True unless the person, or the kind of credential in use, turns telemetry off. */
export function isOnboardingTelemetryEnabled(io: CliIo): boolean {
    const doNotTrack = io.env[DO_NOT_TRACK_ENVIRONMENT_VARIABLE]?.trim().toLowerCase();
    if (doNotTrack && doNotTrack !== '0' && doNotTrack !== 'false') return false;
    const setting = io.env[TELEMETRY_ENVIRONMENT_VARIABLE]?.trim().toLowerCase();
    if (setting !== undefined && TELEMETRY_OFF_VALUES.has(setting)) return false;
    // An API key in the environment is unattended use (CI); there is no person setting anything up.
    return !io.env.MODEM_API_KEY?.trim();
}

/**
 * Queues one setup event. Returns at once: the event is sent in the background, in the order recorded, and
 * nothing it does can fail the command.
 */
export function recordOnboardingEvent(
    dependencies: CliCommandDependencies,
    event: OnboardingEvent,
    properties: OnboardingEventProperties = {},
): void {
    const { io } = dependencies;
    if (!isOnboardingTelemetryEnabled(io)) return;
    const invocation = invocations.get(io) ?? { queue: Promise.resolve(), stopped: false };
    invocations.set(io, invocation);
    invocation.queue = invocation.queue.then(async () => {
        if (invocation.stopped) return;
        try {
            await sendOnboardingEvent(dependencies, event, properties);
        } catch {
            // Unreachable, slow, refused, or an unwritable home directory: setup carries on, quietly, without telemetry.
            invocation.stopped = true;
        }
    });
}

/**
 * The current setup journey's run id, starting a journey when none is current, so the sign-in link can carry the id
 * its events are sent under and Modem can tie a signup from that link to the journey. Waits for events already
 * queued in this invocation first, so it reads the journey they started. Undefined when telemetry is off or the state
 * file cannot be read or written: like every telemetry call, it never fails the command.
 */
export async function reserveOnboardingRunId(dependencies: CliCommandDependencies): Promise<string | undefined> {
    const { io } = dependencies;
    if (!isOnboardingTelemetryEnabled(io)) return undefined;
    await invocations.get(io)?.queue;
    try {
        const now = (dependencies.clock ?? SYSTEM_CLI_CLOCK).now();
        const statePath = resolveModemHomePath(io, TELEMETRY_STATE_FILE_NAME);
        const stored = (await readPrivateRecord(io, statePath, telemetryStateSchema)) ?? { notice_shown: false };
        const current = currentRunId(stored, now);
        if (current !== undefined) return current;
        const runId = randomUUID();
        await writePrivateRecord(
            io,
            statePath,
            telemetryStateSchema.parse({ notice_shown: stored.notice_shown, run_id: runId, run_started_at: now }),
        );
        return runId;
    } catch {
        return undefined;
    }
}

/** The stored journey's run id while it is current, otherwise undefined. */
function currentRunId(stored: TelemetryState, now: number): string | undefined {
    return stored.run_id !== undefined && now - (stored.run_started_at ?? 0) <= RUN_MAX_AGE_MS ? stored.run_id : undefined;
}

/** Waits for the events still in flight. Each is already bounded, so this cannot hold a finished command for long. */
export async function flushOnboardingTelemetry(io: CliIo): Promise<void> {
    const invocation = invocations.get(io);
    if (invocation === undefined) return;
    invocations.delete(io);
    await invocation.queue;
}

async function sendOnboardingEvent(
    dependencies: CliCommandDependencies,
    event: OnboardingEvent,
    properties: OnboardingEventProperties,
): Promise<void> {
    const { io } = dependencies;
    const validProperties = propertiesSchema.parse(properties);
    const now = (dependencies.clock ?? SYSTEM_CLI_CLOCK).now();
    const statePath = resolveModemHomePath(io, TELEMETRY_STATE_FILE_NAME);
    const stored = (await readPrivateRecord(io, statePath, telemetryStateSchema)) ?? { notice_shown: false };

    const currentRun = currentRunId(stored, now);
    const runIsCurrent = currentRun !== undefined;
    // Finishing is only meaningful for a setup this machine saw start; a bare `modem status` on a finished setup says nothing new.
    if (event === 'setup_completed' && !runIsCurrent) return;
    const runId = currentRun ?? randomUUID();

    if (!stored.notice_shown) io.writeStderr(TELEMETRY_NOTICE);
    // The journey ends with `setup_completed`: its id is dropped so the event cannot be sent twice.
    const next: TelemetryState =
        event === 'setup_completed'
            ? { notice_shown: true }
            : { notice_shown: true, run_id: runId, run_started_at: runIsCurrent ? (stored.run_started_at ?? now) : now };
    await writePrivateRecord(io, statePath, telemetryStateSchema.parse(next));

    const { appUrl } = resolveModemOrigins(io);
    const agentHost = detectAgentHost(io);
    const response = await dependencies.fetchImplementation(new URL('api/cli/events', appUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            run_id: runId,
            event,
            cli_version: MODEM_CLI_VERSION,
            os: io.platform,
            agent_host: agentHost,
            properties: Object.keys(validProperties).length === 0 ? undefined : validProperties,
        }),
        signal: AbortSignal.timeout(TELEMETRY_REQUEST_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new Error('telemetry endpoint refused the event');
}
