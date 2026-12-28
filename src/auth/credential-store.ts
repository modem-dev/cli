import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CliClock } from '../core/cli-clock.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { isValidHttpHeaderValue } from '../http/http-header-value.ts';
import { isProcessBackedCliIo } from '../output/command-output.ts';
import { assertNoSymlinkOrJunctionAncestors } from '../safety/fs-containment.ts';
import { authkitEndpointsSchema } from './agent-registration.ts';
import { DEFAULT_PROFILE_NAME, getActiveProfile } from './profile-context.ts';

/**
 * Local persistence for the credential `modem auth login` stores: a mode-0600 JSON file under
 * `~/.modem/credentials.json`. It holds a signed-in person's WorkOS Agent Registration (the assertion and its
 * rotating refresh token, never an access token), the AuthKit issuer it came from, and the organization it is
 * for. A file CLI 0.2.x left holding an org API key is still recognised, so it can be named and replaced, but
 * it is never sent. Two siblings share the same write discipline: `pending-login.json`, the claim token of a
 * sign-in waiting for its code, and `credentials.lock`, the cross-process refresh lock.
 *
 * All three belong to the active profile. The default profile keeps them directly under `~/.modem`; a
 * named profile keeps its own set under `~/.modem/profiles/<name>/`, so two profiles never share a
 * sign-in, a pending sign-in, or a refresh lock.
 */

const CREDENTIAL_DIRECTORY_NAME = '.modem';
const PROFILES_DIRECTORY_NAME = 'profiles';
const CREDENTIAL_FILE_NAME = 'credentials.json';
const PENDING_LOGIN_FILE_NAME = 'pending-login.json';
const CREDENTIAL_LOCK_FILE_NAME = 'credentials.lock';
/** How often a process waiting on another's token refresh re-checks the lock. */
const CREDENTIAL_LOCK_POLL_MS = 100;
/** A lock held longer than this belongs to a process that died mid-refresh; one refresh is a single HTTP round trip. */
const CREDENTIAL_LOCK_STALE_MS = 15_000;

const MODEM_API_KEY_PREFIX = 'modem_';

/** Bound on stored credential bytes; the one-field record is a few hundred at most. Reading bounded is what makes the read no-follow. */
const MAX_CREDENTIAL_FILE_BYTES = 64 * 1024;
/** Permission bits that must never be set on the credential file, which the CLI writes at 0600. */
const CREDENTIAL_FORBIDDEN_MODE_BITS = 0o077;
/** Bounded-read refusals that mean the credential path itself was unsafe, not merely unreadable. */
const UNSAFE_CREDENTIAL_READ_CODES: ReadonlySet<string> = new Set([
    'CLI_REQUEST_INPUT_SYMLINK_REJECTED',
    'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
]);

/** An org API key: `modem_`-prefixed and safe to place in an HTTP header. */
export const modemApiKeySchema = z
    .string()
    .refine(
        (candidate) => candidate.startsWith(MODEM_API_KEY_PREFIX) && candidate.length > MODEM_API_KEY_PREFIX.length,
        'api_key must be a modem_-prefixed key',
    )
    .refine(isValidHttpHeaderValue, 'api_key contains invalid control characters');

const bearerTokenSchema = z.string().min(1).max(16_384).refine(isValidHttpHeaderValue, 'token contains invalid control characters');

const personCredentialSchema = z.strictObject({
    /** Dashboard origin the person signed in through. */
    app_origin: z.string().min(1),
    /** API and MCP origins in force when the person signed in; an access token is never sent to any other. */
    api_origin: z.string().min(1),
    mcp_origin: z.string().min(1),
    /** The AuthKit issuer and endpoints the registration was made with; the assertion and refresh token go only there. */
    authkit: authkitEndpointsSchema,
    /** The email the registration was made for (WorkOS's `login_hint`). */
    email: z.string().min(1),
    /** WorkOS Agent Registration's identity: exchanged for a short-lived access token per command, never sent to Modem. */
    assertion: bearerTokenSchema,
    /** Rotates the assertion; spent on every refresh, so it is overwritten each time. */
    refresh_token: bearerTokenSchema,
    /** The WorkOS organization picked on the claim page, once the first access token has named it. */
    workos_organization_id: z.string().min(1).optional(),
    /** The Modem organization `/v1/whoami` reported for it. */
    organization: z.strictObject({ id: z.string(), slug: z.string(), name: z.string() }).optional(),
});

const storedCredentialSchema = z.union([
    z.strictObject({ api_key: modemApiKeySchema }),
    z.strictObject({ person: personCredentialSchema }),
]);

/** The stored credential record: a person's agent registration, or an org API key CLI 0.2.x stored. */
export type StoredCredential = z.infer<typeof storedCredentialSchema>;
/** A signed-in person's agent registration and the organization it is for. */
export type StoredPersonCredential = z.infer<typeof personCredentialSchema>;

const pendingLoginSchema = z.strictObject({
    app_origin: z.string().min(1),
    authkit: authkitEndpointsSchema,
    email: z.string().min(1),
    /** The claim token: a secret that mints new attempts and redeems the code. It never leaves this file. */
    claim_token: bearerTokenSchema,
    /** The claim page link of the current attempt, with attribution; safe to print. */
    verification_url: z.string().min(1),
    /** Epoch milliseconds the current attempt lapses at (five minutes after it was minted). */
    attempt_expires_at: z.number().int(),
});

/** The one sign-in waiting for its code, resumable with `modem auth login --resume`. The claim token never leaves this file. */
export type PendingLogin = z.infer<typeof pendingLoginSchema>;

/**
 * Why a stored credential could not be used, mapped to the public `error.details.reason`.
 *
 * `missing` — no file; `invalid` — present but not a valid one-field record; `unreadable` — the file
 * could not be read; `insecure` — the path is unsafe to read: a symlink or non-regular leaf that could
 * redirect the read, or a file another user owns; `unprotected` — this user's own credential, but left
 * readable by other local users.
 *
 * `insecure` and `unprotected` are split because only one of them is repairable. Login cannot make
 * someone else's file this user's, but it does fix loose permissions by rewriting the credential through
 * a mode-0600 staging file and a rename.
 */
export type CredentialFailureReason = 'missing' | 'invalid' | 'unreadable' | 'insecure' | 'unprotected';

/** The stored credential, or the reason it is unavailable. */
export type CredentialReadResult =
    | { readonly status: 'ok'; readonly credential: StoredCredential }
    | { readonly status: 'error'; readonly reason: CredentialFailureReason };

type PrivateFileReadResult =
    | { readonly status: 'ok'; readonly serialized: string }
    | { readonly status: 'error'; readonly reason: Exclude<CredentialFailureReason, 'invalid'> };

/** Resolves the credential path under the user's home directory. */
export function resolveCredentialFilePath(io: CliIo): string {
    return resolvePrivateModemFilePath(io, CREDENTIAL_FILE_NAME);
}

/** Resolves one of the active profile's private files. */
function resolvePrivateModemFilePath(io: CliIo, fileName: string): string {
    return resolveProfileFilePath(io, getActiveProfile(io).name, fileName);
}

/** Resolves a path under the private `~/.modem` directory, which every profile shares. */
export function resolveModemHomePath(io: CliIo, ...segments: readonly string[]): string {
    const home = io.env.HOME?.trim();
    if (!home) {
        throw new CliExit('The HOME environment variable is required to locate the Modem credential', 1, {
            code: 'CLI_HOME_REQUIRED',
        });
    }
    return path.join(home, CREDENTIAL_DIRECTORY_NAME, ...segments);
}

/** Resolves one file of a named profile; the default profile's files sit directly under `~/.modem`. */
export function resolveProfileFilePath(io: CliIo, profileName: string, fileName: string): string {
    if (profileName === DEFAULT_PROFILE_NAME) return resolveModemHomePath(io, fileName);
    return resolveModemHomePath(io, PROFILES_DIRECTORY_NAME, profileName, fileName);
}

/** The directory holding every named profile. */
export function resolveProfilesDirectory(io: CliIo): string {
    return resolveModemHomePath(io, PROFILES_DIRECTORY_NAME);
}

/** The private files one profile owns besides its settings: the sign-in, a pending sign-in, and the refresh lock. */
export function resolveProfileStateFilePaths(io: CliIo, profileName: string) {
    return {
        credential: resolveProfileFilePath(io, profileName, CREDENTIAL_FILE_NAME),
        pendingLogin: resolveProfileFilePath(io, profileName, PENDING_LOGIN_FILE_NAME),
        lock: resolveProfileFilePath(io, profileName, CREDENTIAL_LOCK_FILE_NAME),
    };
}

/**
 * Reads one private JSON record under the credential's read discipline (bounded, no-follow, owner-checked),
 * or undefined when it is missing, unsafe to read, or not what `schema` describes.
 */
export async function readPrivateRecord<Schema extends z.ZodType>(
    io: CliIo,
    filePath: string,
    schema: Schema,
): Promise<z.output<Schema> | undefined> {
    const result = await readPrivateModemFile(io, filePath);
    if (result.status === 'error') return undefined;
    return parseStoredRecord(schema, result.serialized);
}

/** Atomically writes one private JSON record at mode 0600. */
export async function writePrivateRecord<Value>(io: CliIo, filePath: string, value: Value): Promise<void> {
    await writePrivateModemFile(io, filePath, JSON.stringify(value));
}

/** Deletes one private file, refusing an unsafe ancestor path. Returns whether one was present. */
export async function deletePrivateFile(io: CliIo, filePath: string): Promise<boolean> {
    return deletePrivateModemFile(io, filePath);
}

/**
 * Reads the stored credential, classifying why it is unavailable so callers can report a stable reason.
 *
 * The read is bounded, which is what makes it safe rather than merely small: the bounded reader opens the
 * file `O_NOFOLLOW` and refuses anything that is not a regular file, so a planted symlink, FIFO, or device
 * at the credential path cannot redirect the read into a file whose `api_key` would then be sent to the
 * API. That refusal is part of the open itself, not an advisory pre-check followed by a racy read. Real
 * filesystem IO additionally refuses a credential another user owns or can read, which is a stat of the
 * same path and so does carry a residual TOCTOU window; it is a second line behind the no-follow open.
 */
export async function readStoredCredential(io: CliIo): Promise<CredentialReadResult> {
    const result = await readPrivateModemFile(io, resolveCredentialFilePath(io));
    if (result.status === 'error') return result;
    const credential = parseStoredRecord(storedCredentialSchema, result.serialized);
    if (credential === undefined) return { status: 'error', reason: 'invalid' };
    return { status: 'ok', credential };
}

/** Reads one private Modem file under the bounded, no-follow, owner-checked discipline the credential uses. */
async function readPrivateModemFile(io: CliIo, credentialPath: string): Promise<PrivateFileReadResult> {
    const state = await io.inspectPath(credentialPath).catch(() => undefined);
    if (state?.kind === 'missing') return { status: 'error', reason: 'missing' };
    if (state?.kind === 'symlink') return { status: 'error', reason: 'insecure' };
    const posixReason = await checkCredentialFilePosixState(io, credentialPath);
    if (posixReason !== undefined) return { status: 'error', reason: posixReason };

    let serialized: string;
    try {
        serialized = await io.readFile(credentialPath, { maxBytes: MAX_CREDENTIAL_FILE_BYTES });
    } catch (cause) {
        if (isUnsafeCredentialPathFailure(cause)) return { status: 'error', reason: 'insecure' };
        // A credential that vanished between the check and the read is simply missing, not unreadable, so
        // re-inspect before withholding the login recovery a missing credential is owed.
        const recheck = await io.inspectPath(credentialPath).catch(() => undefined);
        return { status: 'error', reason: recheck?.kind === 'missing' ? 'missing' : 'unreadable' };
    }
    return { status: 'ok', serialized };
}

/**
 * Classifies a real credential file's POSIX owner and permissions, or returns undefined when both are fine.
 *
 * A credential owned by someone else is never a legitimate state — it is a file placed there for this CLI
 * to pick up and send — and no login can turn it into this user's file, so it is `insecure`. A credential
 * this user owns but left group- or world-readable is their own working file exposed to every other local
 * account; that is `unprotected`, and login repairs it by rewriting at mode 0600.
 */
async function checkCredentialFilePosixState(io: CliIo, credentialPath: string): Promise<'insecure' | 'unprotected' | undefined> {
    if (!isProcessBackedCliIo(io)) return undefined;
    const currentUserId = process.getuid?.();
    // Windows has no POSIX ownership or permission bits; there the no-follow bounded open stands alone.
    if (currentUserId === undefined) return undefined;
    let stats;
    try {
        stats = await lstat(credentialPath);
    } catch {
        // A path that cannot be stat'd is classified by the read itself, not withheld here.
        return undefined;
    }
    if (stats.uid !== currentUserId) return 'insecure';
    return (stats.mode & CREDENTIAL_FORBIDDEN_MODE_BITS) === 0 ? undefined : 'unprotected';
}

/** True when a bounded read refused the path itself rather than failing to read a legitimate file. */
function isUnsafeCredentialPathFailure(cause: unknown): boolean {
    return cause instanceof CliExit && UNSAFE_CREDENTIAL_READ_CODES.has(cause.code);
}

/** Validates and atomically replaces the stored credential record. */
export async function writeStoredCredential(io: CliIo, credential: StoredCredential): Promise<void> {
    await writePrivateModemFile(io, resolveCredentialFilePath(io), JSON.stringify(storedCredentialSchema.parse(credential)));
}

/** Deletes the stored credential file. Returns whether one was actually present. */
export async function deleteStoredCredential(io: CliIo): Promise<boolean> {
    return deletePrivateModemFile(io, resolveCredentialFilePath(io));
}

/** Reads the sign-in a `--no-wait` login left waiting for its code, or undefined when there is none usable. */
export async function readPendingLogin(io: CliIo): Promise<PendingLogin | undefined> {
    const result = await readPrivateModemFile(io, resolvePrivateModemFilePath(io, PENDING_LOGIN_FILE_NAME));
    if (result.status === 'error') return undefined;
    return parseStoredRecord(pendingLoginSchema, result.serialized);
}

/** Stores the one pending sign-in, replacing any earlier one. */
export async function writePendingLogin(io: CliIo, pendingLogin: PendingLogin): Promise<void> {
    await writePrivateModemFile(
        io,
        resolvePrivateModemFilePath(io, PENDING_LOGIN_FILE_NAME),
        JSON.stringify(pendingLoginSchema.parse(pendingLogin)),
    );
}

/**
 * Names the other profiles that hold a pending sign-in, `default` first. It lets a resume that finds
 * nothing in the active profile say where the sign-in it was probably meant for is waiting.
 */
export async function listOtherProfilesWithPendingLogin(io: CliIo): Promise<readonly string[]> {
    const active = getActiveProfile(io).name;
    const named = [...((await io.listDirectory(resolveProfilesDirectory(io))) ?? [])].sort((left, right) => left.localeCompare(right));
    const candidates = [DEFAULT_PROFILE_NAME, ...named.filter((name) => name !== DEFAULT_PROFILE_NAME)].filter((name) => name !== active);
    const pending: string[] = [];
    for (const name of candidates) {
        const state = await io.inspectPath(resolveProfileStateFilePaths(io, name).pendingLogin).catch(() => undefined);
        if (state !== undefined && state.kind !== 'missing') pending.push(name);
    }
    return pending;
}

/** Removes the pending sign-in. Returns whether one was present. */
export async function deletePendingLogin(io: CliIo): Promise<boolean> {
    return deletePrivateModemFile(io, resolvePrivateModemFilePath(io, PENDING_LOGIN_FILE_NAME));
}

/**
 * Takes the cross-process credential lock, returning the function that releases it.
 *
 * Refresh tokens rotate, so two processes refreshing with the same token would leave one holding a token
 * the server already retired. Holding this lock while refreshing, and re-reading the store once it is held,
 * lets the second process adopt the pair the first one stored instead of spending the retired token.
 *
 * A lock whose recorded `acquired_at` is more than {@link CREDENTIAL_LOCK_STALE_MS} old is taken over: its
 * holder died mid-refresh. Age is read from the lock itself, so a process that arrives late does not wait
 * out a dead holder's full timeout again, and one that arrives while a live holder works never takes it over.
 * A lock with no readable `acquired_at` (a holder that died between creating and writing it) ages from when
 * this process first saw it.
 */
export async function acquireCredentialLock(io: CliIo, clock: CliClock): Promise<() => Promise<void>> {
    const lockPath = resolvePrivateModemFilePath(io, CREDENTIAL_LOCK_FILE_NAME);
    await ensurePrivateModemDirectory(io, lockPath);
    const firstSeenAt = clock.now();
    while (true) {
        const acquiredAt = clock.now();
        const acquired = await io.createExclusiveFile(lockPath, `${JSON.stringify({ pid: process.pid, acquired_at: acquiredAt })}\n`, {
            mode: 0o600,
        });
        if (acquired) return () => releaseCredentialLock(io, lockPath, acquiredAt);
        const heldSince = (await readPrivateRecord(io, lockPath, credentialLockSchema))?.acquired_at ?? firstSeenAt;
        if (clock.now() - heldSince >= CREDENTIAL_LOCK_STALE_MS) {
            await io.removeFile(lockPath).catch(() => undefined);
            continue;
        }
        await clock.sleep(CREDENTIAL_LOCK_POLL_MS);
    }
}

const credentialLockSchema = z.object({ pid: z.number().int(), acquired_at: z.number().int() });

/**
 * Removes the lock only while it is still the one this process created. A holder slow enough to have had its
 * lock taken over must not delete the lock its successor now holds.
 */
async function releaseCredentialLock(io: CliIo, lockPath: string, acquiredAt: number): Promise<void> {
    const current = await readPrivateRecord(io, lockPath, credentialLockSchema);
    if (current !== undefined && (current.pid !== process.pid || current.acquired_at !== acquiredAt)) return;
    await io.removeFile(lockPath).catch(() => undefined);
}

/** Deletes one private Modem file, refusing an unsafe ancestor path. Returns whether one was present. */
async function deletePrivateModemFile(io: CliIo, credentialPath: string): Promise<boolean> {
    const state = await io.inspectPath(credentialPath).catch(() => ({ kind: 'missing' }) as const);
    if (state.kind === 'missing') return false;
    // Refuse deletion through an unsafe ancestor path so logout cannot be redirected outside the trusted path.
    try {
        await assertCredentialDirectoryIsSafe(io, credentialPath);
    } catch (cause) {
        throw new CliExit(`Refusing to delete a Modem credential through an unsafe path: ${credentialPath}`, 1, {
            code: 'CLI_CREDENTIAL_PATH_UNSAFE',
            safeDetails: { path: credentialPath },
            cause,
        });
    }
    await io.removeFile(credentialPath);
    return true;
}

/** Creates the private directory at 0700 after refusing a linked ancestor, and checks it again afterwards. */
async function ensurePrivateModemDirectory(io: CliIo, filePath: string): Promise<void> {
    await assertCredentialDirectoryIsSafe(io, filePath);
    await io.mkdir(path.dirname(filePath), { mode: 0o700 });
    // Check again after creation so neither chmod nor a later write follows a directory-link leaf.
    await assertCredentialDirectoryIsSafe(io, filePath);
}

/** Writes a private file atomically at mode 0600, so a crash can't leave a half-written or world-readable file. */
async function writePrivateModemFile(io: CliIo, credentialPath: string, serialized: string): Promise<void> {
    const temporaryPath = `${credentialPath}.tmp-${randomUUID()}`;
    try {
        await ensurePrivateModemDirectory(io, credentialPath);
        await io.writeFile(temporaryPath, `${serialized}\n`, { mode: 0o600 });
        await io.renameFile(temporaryPath, credentialPath);
    } catch (cause) {
        await io.removeFile(temporaryPath).catch(() => undefined);
        throw new CliExit(`Modem credential could not be written: ${credentialPath}`, 1, {
            code: 'CLI_CREDENTIAL_WRITE_FAILED',
            safeDetails: { path: credentialPath },
            cause,
        });
    }
}

/** Refuses credential writes through a symlink or junction beneath the configured HOME boundary. */
async function assertCredentialDirectoryIsSafe(io: CliIo, credentialPath: string): Promise<void> {
    const credentialDirectory = path.dirname(credentialPath);
    const state = await io.inspectPath(credentialDirectory);
    if (state.kind === 'symlink') {
        throw new Error(`Modem credential directory is a symlink or junction: ${credentialDirectory}`);
    }
    if (!isProcessBackedCliIo(io)) return;
    const home = io.env.HOME?.trim();
    if (!home) return;
    await assertNoSymlinkOrJunctionAncestors(credentialPath, { boundaryDirectory: home });
}

/** Validates a serialized record, discarding anything outside its strict schema. */
function parseStoredRecord<Schema extends z.ZodType>(schema: Schema, serialized: string): z.output<Schema> | undefined {
    const trimmed = serialized.trim();
    if (!trimmed) return undefined;
    try {
        const result = schema.safeParse(JSON.parse(trimmed));
        return result.success ? result.data : undefined;
    } catch {
        return undefined;
    }
}
