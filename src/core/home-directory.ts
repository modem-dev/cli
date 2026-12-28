import { CliExit } from './cli-errors.ts';
import type { CliIo } from './cli-io.ts';

/**
 * The person's home directory: `HOME`, or the account's own when that is unset, as in a native Windows shell.
 * Undefined when neither exists; a caller that cannot work without one uses {@link requireHomeDirectory}.
 */
export function resolveHomeDirectory(io: CliIo): string | undefined {
    return io.env.HOME?.trim() || io.accountHomeDirectory();
}

/** The home directory, or the failure with `message`, which says what needed one and how to go on without it. */
export function requireHomeDirectory(io: CliIo, message: string): string {
    const home = resolveHomeDirectory(io);
    if (home !== undefined) return home;
    throw new CliExit(message, 3, { code: 'CLI_HOME_REQUIRED' });
}
