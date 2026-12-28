import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { MODEM_PRODUCTION_API_URL, MODEM_PRODUCTION_DASHBOARD_URL, MODEM_PRODUCTION_MCP_URL, parseModemEndpoint } from './cli-config.ts';
import {
    deletePrivateFile,
    readPrivateRecord,
    resolveModemHomePath,
    resolveProfileFilePath,
    resolveProfilesDirectory,
    resolveProfileStateFilePaths,
    writePrivateRecord,
} from './credential-store.ts';
import {
    DEFAULT_PROFILE_NAME,
    PROFILE_FLAG,
    type ActiveProfile,
    type ProfileOrigins,
    type ProfileSelectionSource,
} from './profile-context.ts';

/**
 * Named profiles: each is one Modem deployment (dashboard, API and MCP endpoints) with its own sign-in,
 * selected organization and pending sign-in, so a person can stay signed in to production and to a local or
 * preview stack at once.
 *
 * A profile's settings live in `~/.modem/profiles/<name>/profile.json`; which profile is active when none is
 * named lives in `~/.modem/config.json`. The `default` profile has no settings file: it is production, and
 * its files are where the CLI has always kept them.
 */

/** Names the active profile for a shell or a multi-step flow. */
export const PROFILE_ENVIRONMENT_VARIABLE = 'MODEM_PROFILE';

const PROFILE_SETTINGS_FILE_NAME = 'profile.json';
const CLI_CONFIG_FILE_NAME = 'config.json';

/** A profile name is a directory name, so it is kept to a short, shell-safe alphabet. */
const profileNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/u);
const profileSettingsSchema = z.strictObject({ app_url: z.string().min(1), api_url: z.string().min(1), mcp_url: z.string().min(1) });
const cliConfigSchema = z.strictObject({ active_profile: profileNameSchema });

/** One profile as `modem profile list` and `show` report it. */
export interface ProfileReport {
    readonly name: string;
    readonly active: boolean;
    readonly app_url: string;
    readonly api_url: string;
    readonly mcp_url: string;
    /** Whether a sign-in is stored for this profile. It says nothing about whether the server still accepts it. */
    readonly signed_in: boolean;
}

/** The endpoints `profile add` was given; an omitted one is production's. */
export interface ProfileEndpointsInput {
    readonly appUrl?: string;
    readonly apiUrl?: string;
    readonly mcpUrl?: string;
}

const PRODUCTION_ORIGINS: ProfileOrigins = {
    app_url: MODEM_PRODUCTION_DASHBOARD_URL,
    api_url: MODEM_PRODUCTION_API_URL,
    mcp_url: MODEM_PRODUCTION_MCP_URL,
};

/** Validates a profile name, failing as a usage error that says what a name may be. */
export function parseProfileName(value: string): string {
    const parsed = profileNameSchema.safeParse(value.trim());
    if (parsed.success) return parsed.data;
    throw new CliExit('A profile name is 1 to 32 lowercase letters, digits, "-" or "_", starting with a letter or digit', 3, {
        code: 'CLI_PROFILE_NAME_INVALID',
    });
}

/**
 * Removes `--profile <name>` (or `--profile=<name>`) from an argument vector, wherever it appears before a
 * bare `--`. The flag is read here rather than by the command parser because the profile decides which
 * files and endpoints every command sees, before any command is built.
 */
export function extractProfileFlag(argumentVector: readonly string[]): { readonly argv: readonly string[]; readonly profile?: string } {
    const argv: string[] = [];
    let profile: string | undefined;
    for (let index = 0; index < argumentVector.length; index += 1) {
        const argument = argumentVector[index] ?? '';
        if (argument === '--') {
            argv.push(...argumentVector.slice(index));
            break;
        }
        if (argument === PROFILE_FLAG) {
            const value = argumentVector[index + 1];
            if (value === undefined || value.startsWith('-')) {
                throw new CliExit(`${PROFILE_FLAG} needs a profile name`, 3, { code: 'CLI_OPTION_VALUE_REQUIRED' });
            }
            profile = parseProfileName(value);
            index += 1;
        } else if (argument.startsWith(`${PROFILE_FLAG}=`)) {
            profile = parseProfileName(argument.slice(PROFILE_FLAG.length + 1));
        } else {
            argv.push(argument);
        }
    }
    return profile === undefined ? { argv } : { argv, profile };
}

/**
 * Resolves the profile one invocation runs under: `--profile`, then `MODEM_PROFILE`, then the profile
 * `modem profile use` stored, then `default`. A named profile that does not exist is an error, except with
 * `tolerateUnknown`, which the `profile` commands use so a stale choice cannot lock a person out of fixing it.
 */
export async function resolveActiveProfile(io: CliIo, flagValue: string | undefined, tolerateUnknown: boolean): Promise<ActiveProfile> {
    const selection = await readProfileSelection(io, flagValue);
    if (selection.name === DEFAULT_PROFILE_NAME) return { name: DEFAULT_PROFILE_NAME, selectedBy: selection.selectedBy };
    const origins = await readProfileOrigins(io, selection.name);
    if (origins !== undefined) return { name: selection.name, selectedBy: selection.selectedBy, origins };
    // A stored choice that points at a removed profile is stale state, not a request; only an explicit name fails.
    if (tolerateUnknown || selection.selectedBy === 'config') return { name: DEFAULT_PROFILE_NAME, selectedBy: 'default' };
    throw createUnknownProfileError(selection.name);
}

async function readProfileSelection(
    io: CliIo,
    flagValue: string | undefined,
): Promise<{ readonly name: string; readonly selectedBy: ProfileSelectionSource }> {
    if (flagValue !== undefined) return { name: flagValue, selectedBy: 'flag' };
    const environmentValue = io.env[PROFILE_ENVIRONMENT_VARIABLE]?.trim();
    if (environmentValue) return { name: parseProfileName(environmentValue), selectedBy: 'environment' };
    const config = await readPrivateRecord(io, resolveModemHomePath(io, CLI_CONFIG_FILE_NAME), cliConfigSchema);
    if (config !== undefined) return { name: config.active_profile, selectedBy: 'config' };
    return { name: DEFAULT_PROFILE_NAME, selectedBy: 'default' };
}

/** Reads a named profile's endpoints, or undefined when the profile does not exist or its settings are unusable. */
async function readProfileOrigins(io: CliIo, name: string): Promise<ProfileOrigins | undefined> {
    const settings = await readPrivateRecord(io, resolveProfileFilePath(io, name, PROFILE_SETTINGS_FILE_NAME), profileSettingsSchema);
    if (settings === undefined) return undefined;
    try {
        return normalizeEndpoints({ appUrl: settings.app_url, apiUrl: settings.api_url, mcpUrl: settings.mcp_url });
    } catch {
        return undefined;
    }
}

/** Validates the endpoints of a profile, filling an omitted one with production's. */
function normalizeEndpoints(input: ProfileEndpointsInput): ProfileOrigins {
    return {
        app_url: parseModemEndpoint(input.appUrl, PRODUCTION_ORIGINS.app_url, '--app-url').toString(),
        api_url: parseModemEndpoint(input.apiUrl, PRODUCTION_ORIGINS.api_url, '--api-url').toString(),
        mcp_url: parseModemEndpoint(input.mcpUrl, PRODUCTION_ORIGINS.mcp_url, '--mcp-url').toString(),
    };
}

/** Every profile, `default` first, then the named ones in name order. */
export async function listProfiles(io: CliIo, active: ActiveProfile): Promise<readonly ProfileReport[]> {
    const names = [...((await io.listDirectory(resolveProfilesDirectory(io))) ?? [])]
        .filter((entry) => profileNameSchema.safeParse(entry).success && entry !== DEFAULT_PROFILE_NAME)
        .sort((left, right) => left.localeCompare(right));
    const reports: ProfileReport[] = [await describeProfile(io, DEFAULT_PROFILE_NAME, PRODUCTION_ORIGINS, active)];
    for (const name of names) {
        const origins = await readProfileOrigins(io, name);
        if (origins !== undefined) reports.push(await describeProfile(io, name, origins, active));
    }
    return reports;
}

/** One profile's report; fails when a named profile does not exist. */
export async function showProfile(io: CliIo, name: string, active: ActiveProfile): Promise<ProfileReport> {
    if (name === DEFAULT_PROFILE_NAME) return describeProfile(io, name, PRODUCTION_ORIGINS, active);
    const origins = await readProfileOrigins(io, name);
    if (origins === undefined) throw createUnknownProfileError(name);
    return describeProfile(io, name, origins, active);
}

/** Creates a named profile. An existing profile is never overwritten: its sign-in is bound to its endpoints. */
export async function addProfile(io: CliIo, name: string, endpoints: ProfileEndpointsInput, active: ActiveProfile): Promise<ProfileReport> {
    if (name === DEFAULT_PROFILE_NAME) {
        throw new CliExit('The default profile always exists and addresses production; choose another name', 3, {
            code: 'CLI_PROFILE_RESERVED',
        });
    }
    if ((await readProfileOrigins(io, name)) !== undefined) {
        throw new CliExit(`A profile named ${name} already exists; remove it first to change its endpoints`, 3, {
            code: 'CLI_PROFILE_EXISTS',
            nextStep: { action: 'show_profile', argv: ['modem', 'profile', 'show', name] },
        });
    }
    const origins = normalizeEndpoints(endpoints);
    await writePrivateRecord(io, resolveProfileFilePath(io, name, PROFILE_SETTINGS_FILE_NAME), origins);
    return describeProfile(io, name, origins, active);
}

/**
 * Removes a named profile's settings and any pending sign-in. A profile that still holds a sign-in is
 * refused: removing it here would leave the session alive on the server, so the person signs out first.
 * Returns whether the stored active choice pointed at it and was reset to `default`.
 */
export async function removeProfile(io: CliIo, name: string): Promise<{ readonly activeReset: boolean }> {
    if (name === DEFAULT_PROFILE_NAME) {
        throw new CliExit('The default profile cannot be removed; `modem auth logout` clears its sign-in', 3, {
            code: 'CLI_PROFILE_RESERVED',
        });
    }
    if ((await readProfileOrigins(io, name)) === undefined) throw createUnknownProfileError(name);
    const files = resolveProfileStateFilePaths(io, name);
    if ((await io.inspectPath(files.credential)).kind !== 'missing') {
        throw new CliExit(`Profile ${name} is still signed in; sign out of it first so its session is revoked`, 3, {
            code: 'CLI_PROFILE_SIGNED_IN',
            nextStep: { action: 'sign_out', argv: ['modem', PROFILE_FLAG, name, 'auth', 'logout'] },
        });
    }
    await deletePrivateFile(io, files.pendingLogin);
    await deletePrivateFile(io, files.lock);
    await deletePrivateFile(io, resolveProfileFilePath(io, name, PROFILE_SETTINGS_FILE_NAME));
    const configPath = resolveModemHomePath(io, CLI_CONFIG_FILE_NAME);
    const config = await readPrivateRecord(io, configPath, cliConfigSchema);
    if (config?.active_profile !== name) return { activeReset: false };
    await deletePrivateFile(io, configPath);
    return { activeReset: true };
}

/** Stores the profile later invocations use when neither `--profile` nor `MODEM_PROFILE` names one. */
export async function useProfile(io: CliIo, name: string): Promise<ProfileReport> {
    const configPath = resolveModemHomePath(io, CLI_CONFIG_FILE_NAME);
    if (name === DEFAULT_PROFILE_NAME) {
        await deletePrivateFile(io, configPath);
        return describeProfile(io, name, PRODUCTION_ORIGINS, { name, selectedBy: 'default' });
    }
    const origins = await readProfileOrigins(io, name);
    if (origins === undefined) throw createUnknownProfileError(name);
    await writePrivateRecord(io, configPath, cliConfigSchema.parse({ active_profile: name }));
    return describeProfile(io, name, origins, { name, selectedBy: 'config' });
}

async function describeProfile(io: CliIo, name: string, origins: ProfileOrigins, active: ActiveProfile): Promise<ProfileReport> {
    const credentialState = await io.inspectPath(resolveProfileStateFilePaths(io, name).credential);
    return { name, active: active.name === name, ...origins, signed_in: credentialState.kind !== 'missing' };
}

function createUnknownProfileError(name: string): CliExit {
    return new CliExit(`No profile is named ${name}; create it with \`modem profile add ${name}\``, 3, {
        code: 'CLI_PROFILE_UNKNOWN',
        safeDetails: { profile: name },
        nextStep: { action: 'list_profiles', argv: ['modem', 'profile', 'list'] },
    });
}
