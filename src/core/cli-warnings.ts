import { pinProfileInProse } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import type { CliIo } from './cli-io.ts';

/** A non-fatal notice about the invocation itself: it is written to stderr and carried in the result's `meta.warnings`. */
export interface CliWarning {
    readonly code: string;
    readonly message: string;
}

const warningsByInvocation = new WeakMap<CliIo, CliWarning[]>();

/**
 * Records one warning for this invocation and writes it to stderr at once, so a person sees it even when the
 * command later fails. A code is reported once per invocation however many times it is raised.
 */
export function addCliWarning(io: CliIo, warning: CliWarning): void {
    const warnings = warningsByInvocation.get(io) ?? [];
    if (warnings.some((existing) => existing.code === warning.code)) return;
    // A warning that names a command names it for the profile this invocation runs under.
    const message = pinProfileInProse(warning.message, getActiveProfile(io));
    warningsByInvocation.set(io, [...warnings, { code: warning.code, message }]);
    io.writeStderr(`warning: ${message}\n`);
}

/** The warnings raised so far in this invocation, for the result envelope. */
export function readCliWarnings(io: CliIo): readonly CliWarning[] {
    return warningsByInvocation.get(io) ?? [];
}

/** Forgets this invocation's warnings; the entry point calls it so a reused IO object starts each run clean. */
export function resetCliWarnings(io: CliIo): void {
    warningsByInvocation.delete(io);
}
