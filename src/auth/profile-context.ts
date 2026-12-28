import type { CliIo } from '../core/cli-io.ts';

/** Names the active profile for one invocation; wins over `MODEM_PROFILE` and the stored choice. */
export const PROFILE_FLAG = '--profile';

/** The profile every invocation uses unless another is named; its files stay directly under `~/.modem`. */
export const DEFAULT_PROFILE_NAME = 'default';

/** The endpoints a named profile addresses, as stored. The default profile has none: it addresses production. */
export interface ProfileOrigins {
    readonly app_url: string;
    readonly api_url: string;
    readonly mcp_url: string;
}

/** How the active profile was chosen, most specific first. */
export type ProfileSelectionSource = 'flag' | 'environment' | 'config' | 'default';

/** The profile one invocation runs under: its own endpoints, sign-in, organization and pending sign-in. */
export interface ActiveProfile {
    readonly name: string;
    readonly selectedBy: ProfileSelectionSource;
    readonly origins?: ProfileOrigins;
}

const DEFAULT_PROFILE: ActiveProfile = { name: DEFAULT_PROFILE_NAME, selectedBy: 'default' };
const activeProfiles = new WeakMap<CliIo, ActiveProfile>();

/**
 * Binds the resolved profile to this invocation's IO. The entry point resolves it once, before any command
 * runs; everything that locates a credential file or an endpoint reads it back with {@link getActiveProfile},
 * so no command threads a profile name through its own arguments.
 */
export function setActiveProfile(io: CliIo, profile: ActiveProfile): void {
    activeProfiles.set(io, profile);
}

/** The profile bound to this invocation, or the default profile when none was bound. */
export function getActiveProfile(io: CliIo): ActiveProfile {
    return activeProfiles.get(io) ?? DEFAULT_PROFILE;
}
