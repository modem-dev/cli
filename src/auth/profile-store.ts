import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { resolveHomeDirectory } from '../core/home-directory.ts';
import { renderArgv } from '../output/text-render.ts';
import { MODEM_PRODUCTION_API_URL, MODEM_PRODUCTION_DASHBOARD_URL, MODEM_PRODUCTION_MCP_URL, parseModemEndpoint } from './cli-config.ts';
import {
    deletePrivateFile,
    inspectPrivateRecord,
    readPrivateRecord,
    resolveModemHomePath,
    resolveProfileFilePath,
    resolveProfilesDirectory,
    resolveProfileStateFilePaths,
    writePrivateRecord,
    type CredentialFailureReason,
    type PrivateRecordReadResult,
} from './credential-store.ts';
import {
    DEFAULT_PROFILE_NAME,
    PROFILE_FLAG,
    type ActiveProfile,
    type ProfileOrigins,
    type ProfileSelectionSource,
} from './profile-context.ts';

/**
 * Named profiles: each is one Modem deployment (dashboard, API and MCP endpoints) with its own sign-in (and so
 * its own organization) and pending sign-in, so a person can stay signed in to production and to a local or
 * preview stack at once.
 *
 * A profile's settings live in `~/.modem/profiles/<name>/profile.json`; which profile is active when none is
 * named lives in `~/.modem/config.json`. The `default` profile has no settings file: it is production, and
 * its files are where the CLI has always kept them.
 */

/** Names the active profile for a shell or a multi-step flow. */
export const PROFILE_ENVIRONMENT_VARIABLE = 'MODEM_PROFILE';

/** Failures about the stored profile itself, which the `profile` commands exist to repair. */
const PROFILE_STATE_CODES: ReadonlySet<string> = new Set(['CLI_PROFILE_UNKNOWN', 'CLI_PROFILE_UNUSABLE']);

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
 * `modem profile use` stored, then `default`. A chosen profile that does not exist or cannot be read is an error
 * however it was chosen: falling back would run the command, writes included, against another deployment. Not with
 * `tolerateUnknown`, which the `profile` commands use so a stale choice cannot lock a person out of fixing it.
 */
export async function resolveActiveProfile(io: CliIo, flagValue: string | undefined, tolerateUnknown: boolean): Promise<ActiveProfile> {
    try {
        const selection = await readProfileSelection(io, flagValue);
        if (selection.name === DEFAULT_PROFILE_NAME) return selection;
        return { ...selection, origins: await requireProfileOrigins(io, selection.name) };
    } catch (cause) {
        if (tolerateUnknown && cause instanceof CliExit && PROFILE_STATE_CODES.has(cause.code)) {
            return { name: DEFAULT_PROFILE_NAME, selectedBy: 'default' };
        }
        throw cause;
    }
}

async function readProfileSelection(
    io: CliIo,
    flagValue: string | undefined,
): Promise<{ readonly name: string; readonly selectedBy: ProfileSelectionSource }> {
    if (flagValue !== undefined) return { name: flagValue, selectedBy: 'flag' };
    const environmentValue = io.env[PROFILE_ENVIRONMENT_VARIABLE]?.trim();
    if (environmentValue) return { name: parseProfileName(environmentValue), selectedBy: 'environment' };
    // Without a home directory nothing can have been stored, a choice of profile included.
    if (resolveHomeDirectory(io) === undefined) return { name: DEFAULT_PROFILE_NAME, selectedBy: 'default' };
    const configPath = resolveModemHomePath(io, CLI_CONFIG_FILE_NAME);
    const config = await inspectPrivateRecord(io, configPath, cliConfigSchema);
    if (config.status === 'ok') return { name: config.value.active_profile, selectedBy: 'config' };
    if (config.reason === 'missing') return { name: DEFAULT_PROFILE_NAME, selectedBy: 'default' };
    throw createUnusableProfileError(
        'The profile chosen with `modem profile use`',
        configPath,
        config.reason,
        'choose the profile again with `modem profile use <name>`',
    );
}

/** Reads a named profile's endpoints, or why there are none to use. */
async function readProfileOrigins(io: CliIo, name: string): Promise<PrivateRecordReadResult<ProfileOrigins>> {
    const settings = await inspectPrivateRecord(io, resolveProfileFilePath(io, name, PROFILE_SETTINGS_FILE_NAME), profileSettingsSchema);
    if (settings.status === 'error') return settings;
    const { app_url: appUrl, api_url: apiUrl, mcp_url: mcpUrl } = settings.value;
    try {
        return { status: 'ok', value: normalizeEndpoints({ appUrl, apiUrl, mcpUrl }) };
    } catch {
        return { status: 'error', reason: 'invalid' };
    }
}

/** A named profile's endpoints; fails when it does not exist, and differently when its settings cannot be used. */
async function requireProfileOrigins(io: CliIo, name: string): Promise<ProfileOrigins> {
    const origins = await readProfileOrigins(io, name);
    if (origins.status === 'ok') return origins.value;
    if (origins.reason === 'missing') throw createUnknownProfileError(name);
    throw createUnusableProfileError(
        `Profile ${name}`,
        resolveProfileFilePath(io, name, PROFILE_SETTINGS_FILE_NAME),
        origins.reason,
        `create it again, with its endpoints, with \`modem profile add ${name}\``,
    );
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
        if (origins.status === 'ok') reports.push(await describeProfile(io, name, origins.value, active));
    }
    return reports;
}

/** One profile's report; fails when a named profile does not exist. */
export async function showProfile(io: CliIo, name: string, active: ActiveProfile): Promise<ProfileReport> {
    if (name === DEFAULT_PROFILE_NAME) return describeProfile(io, name, PRODUCTION_ORIGINS, active);
    return describeProfile(io, name, await requireProfileOrigins(io, name), active);
}

/**
 * Creates a named profile. An existing profile is never overwritten: its sign-in is bound to its endpoints. Only
 * settings that hold no endpoints any more are replaced, which is how such a profile is repaired.
 */
export async function addProfile(io: CliIo, name: string, endpoints: ProfileEndpointsInput, active: ActiveProfile): Promise<ProfileReport> {
    if (name === DEFAULT_PROFILE_NAME) {
        throw new CliExit('The default profile always exists and addresses production; choose another name', 3, {
            code: 'CLI_PROFILE_RESERVED',
        });
    }
    const existing = await readProfileOrigins(io, name);
    if (existing.status === 'ok' || (existing.reason !== 'missing' && existing.reason !== 'invalid')) {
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
    const settings = await readProfileOrigins(io, name);
    if (settings.status === 'error' && settings.reason === 'missing') throw createUnknownProfileError(name);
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
    const origins = await requireProfileOrigins(io, name);
    await writePrivateRecord(io, configPath, cliConfigSchema.parse({ active_profile: name }));
    return describeProfile(io, name, origins, { name, selectedBy: 'config' });
}

async function describeProfile(io: CliIo, name: string, origins: ProfileOrigins, active: ActiveProfile): Promise<ProfileReport> {
    const credentialState = await io.inspectPath(resolveProfileStateFilePaths(io, name).credential);
    return { name, active: active.name === name, ...origins, signed_in: credentialState.kind !== 'missing' };
}

function createUnknownProfileError(name: string): CliExit {
    return new CliExit(
        `No profile is named ${name}; create it with \`modem profile add ${name}\`, or choose another with \`modem profile use <name>\``,
        3,
        {
            code: 'CLI_PROFILE_UNKNOWN',
            safeDetails: { profile: name },
            nextStep: { action: 'list_profiles', argv: ['modem', 'profile', 'list'] },
        },
    );
}

/**
 * A stored profile file that exists but cannot be used. Its permissions are repaired with `chmod`; a file that
 * holds nothing usable is replaced as `replaceStep` says. One that is a link, or another user's, is left for the
 * person to look at.
 */
function createUnusableProfileError(
    subject: string,
    filePath: string,
    reason: Exclude<CredentialFailureReason, 'missing'>,
    replaceStep: string,
): CliExit {
    const problems = {
        invalid: `is not valid; ${replaceStep}`,
        unreadable: 'could not be read; check its permissions',
        insecure: 'is a link, or belongs to another user; replace it with a file of your own',
        unprotected: `can be read by other users; run \`${renderArgv(['chmod', '600', filePath])}\``,
    } satisfies Record<typeof reason, string>;
    return new CliExit(`${subject} cannot be used: ${filePath} ${problems[reason]}`, 3, {
        code: 'CLI_PROFILE_UNUSABLE',
        safeDetails: { path: filePath, reason },
    });
}
