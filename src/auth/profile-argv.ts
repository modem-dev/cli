import { z } from 'zod';
import type { CliIo } from '../core/cli-io.ts';
import { getActiveProfile, PROFILE_FLAG, type ActiveProfile } from './profile-context.ts';

/**
 * Keeps every command this CLI prints runnable in the profile it was printed under.
 *
 * A profile chosen with `--profile` or `MODEM_PROFILE` exists only for that invocation: the command a result
 * suggests next (`resume_argv`, `use_argv`, `next_steps[].argv`) would otherwise run in whatever profile a
 * bare `modem` resolves to. So those commands are "pinned": `--profile <name>` is inserted right after
 * `modem`. A profile chosen with `modem profile use`, or the default, needs no pin, because a bare command
 * resolves to the same profile.
 *
 * The rule is applied once, where a result leaves the CLI, not where each command is built:
 *
 * - in a payload, every array of strings starting with `modem` under a key named `argv` or ending in
 *   `_argv` is pinned ({@link pinProfileInPayload});
 * - in prose this CLI wrote (an error message, a warning, help, the agent guide), every command written the
 *   way this CLI writes one is pinned ({@link pinProfileInProse}): in backticks, `` `modem ...` ``, or as a
 *   line that starts with `modem` after its indentation. Text from the server or the Modem agent is never
 *   rewritten.
 *
 * Text renderers receive the already pinned payload, plus a {@link ArgvPinner} for a command they compose
 * themselves, so the text a person reads and the JSON an agent reads name the same command.
 */

const MODEM_PROGRAM = 'modem';
const stringArraySchema = z.array(z.string());
const jsonObjectSchema = z.record(z.string(), z.json());
/** A JSON value: what a payload is once it has been through `JSON.stringify`. */
type JsonValue = z.infer<ReturnType<typeof z.json>>;

/** Pins one argv to the invocation's profile; the identity when no pin is needed. */
export type ArgvPinner = (argv: readonly string[]) => readonly string[];

/** True when a bare `modem` command would not resolve to this profile, so printed commands must name it. */
export function needsProfilePin(profile: ActiveProfile): boolean {
    return profile.selectedBy === 'flag' || profile.selectedBy === 'environment';
}

/**
 * Inserts `--profile <name>` after `modem` when the profile needs a pin. An argv for another program
 * (`claude ...`), and one that already names a profile, is returned unchanged.
 */
export function pinProfileArgv(argv: readonly string[], profile: ActiveProfile): readonly string[] {
    if (!needsProfilePin(profile) || argv[0] !== MODEM_PROGRAM) return argv;
    if (argv.some((argument) => argument === PROFILE_FLAG || argument.startsWith(`${PROFILE_FLAG}=`))) return argv;
    return [MODEM_PROGRAM, PROFILE_FLAG, profile.name, ...argv.slice(1)];
}

/** A command as this CLI writes one in prose: after a backtick, or at the start of a line after indentation. */
const PROSE_COMMAND_PATTERN = /(`|^[ \t]*)modem(?= )(?! --profile[ =])/gmu;

/**
 * Pins every `modem ...` command in prose this CLI wrote: one in backticks, and one that starts a line (an
 * example in help or in the agent guide). A command that already names a profile is left as it is.
 */
export function pinProfileInProse(text: string, profile: ActiveProfile): string {
    if (!needsProfilePin(profile)) return text;
    return text.replaceAll(PROSE_COMMAND_PATTERN, `$1${MODEM_PROGRAM} ${PROFILE_FLAG} ${profile.name}`);
}

/**
 * Pins every command in a result payload: each string array starting with `modem` under a key named `argv`
 * or ending in `_argv`, at any depth. Everything else is returned as it was.
 */
export function pinProfileInPayload<Payload>(payload: Payload, profile: ActiveProfile): Payload {
    if (!needsProfilePin(profile) || payload === undefined) return payload;
    let decoded;
    try {
        decoded = z.json().safeParse(JSON.parse(JSON.stringify(payload)));
    } catch {
        return payload;
    }
    if (!decoded.success) return payload;
    // SAFETY: pinning only inserts two strings into string arrays that were already string arrays, so the
    // pinned value has the payload's shape; fields JSON cannot carry (undefined) were optional to begin with.
    return pinJsonValue(decoded.data, undefined, profile) as Payload;
}

/** The pinner for this invocation, for a renderer or a progress line that composes a command of its own. */
export function createArgvPinner(io: CliIo): ArgvPinner {
    const profile = getActiveProfile(io);
    return (argv) => pinProfileArgv(argv, profile);
}

function isArgvKey(key: string | undefined): boolean {
    return key !== undefined && (key === 'argv' || key.endsWith('_argv'));
}

function pinJsonValue(value: JsonValue, key: string | undefined, profile: ActiveProfile): JsonValue {
    if (Array.isArray(value)) {
        const argv = isArgvKey(key) ? stringArraySchema.safeParse(value) : undefined;
        if (argv?.success === true) return [...pinProfileArgv(argv.data, profile)];
        return value.map((entry) => pinJsonValue(entry, undefined, profile));
    }
    const object = jsonObjectSchema.safeParse(value);
    if (!object.success) return value;
    return Object.fromEntries(Object.entries(object.data).map(([field, entry]) => [field, pinJsonValue(entry, field, profile)]));
}
