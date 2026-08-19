import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { isValidHttpHeaderValue } from '../http/http-header-value.ts';
import { isProcessBackedCliIo } from '../output/command-output.ts';
import { assertNoSymlinkOrJunctionAncestors } from '../safety/fs-containment.ts';

/**
 * Local persistence for the single credential `modem auth login` stores: a mode-0600 JSON file under
 * `~/.modem/credentials.json`. The strict one-field record is the CLI's only credential source.
 */

const CREDENTIAL_DIRECTORY_NAME = '.modem';
const CREDENTIAL_FILE_NAME = 'credentials.json';

const MODEM_API_KEY_PREFIX = 'modem_';

const storedCredentialSchema = z.strictObject({
    api_key: z
        .string()
        .refine(
            (candidate) => candidate.startsWith(MODEM_API_KEY_PREFIX) && candidate.length > MODEM_API_KEY_PREFIX.length,
            'api_key must be a modem_-prefixed key',
        )
        .refine(isValidHttpHeaderValue, 'api_key contains invalid control characters'),
});

type StoredCredential = z.infer<typeof storedCredentialSchema>;

/** Resolves the sole credential path under the user's home directory. */
export function resolveCredentialFilePath(io: CliIo): string {
    const home = io.env.HOME?.trim();
    if (!home) {
        throw new CliExit('The HOME environment variable is required to locate the Modem credential', 1, {
            code: 'CLI_HOME_REQUIRED',
        });
    }
    return path.join(home, CREDENTIAL_DIRECTORY_NAME, CREDENTIAL_FILE_NAME);
}

/** Reads the stored credential. Returns `undefined` when the file is missing, unreadable, or invalid. */
export async function readStoredCredential(io: CliIo): Promise<StoredCredential | undefined> {
    const credentialPath = resolveCredentialFilePath(io);
    try {
        return parseStoredCredential(await io.readFile(credentialPath));
    } catch {
        return undefined;
    }
}

/** Validates and atomically persists one API key under the strict one-field credential schema. */
export async function writeStoredCredential(io: CliIo, apiKey: string): Promise<void> {
    const credential = storedCredentialSchema.parse({ api_key: apiKey });
    await writeCredentialFile(io, JSON.stringify(credential));
}

/** Deletes the stored credential file. Returns whether one was actually present. */
export async function deleteStoredCredential(io: CliIo): Promise<boolean> {
    const credentialPath = resolveCredentialFilePath(io);
    const state = await io.inspectPath(credentialPath).catch(() => ({ kind: 'missing' }) as const);
    if (state.kind === 'missing') return false;
    await io.removeFile(credentialPath);
    return true;
}

/** Writes the credential file atomically at mode 0600, so a crash can't leave a half-written or world-readable file. */
async function writeCredentialFile(io: CliIo, serialized: string): Promise<void> {
    const credentialPath = resolveCredentialFilePath(io);
    const temporaryPath = `${credentialPath}.tmp-${randomUUID()}`;
    try {
        await assertCredentialDirectoryIsSafe(io, credentialPath);
        await io.mkdir(path.dirname(credentialPath), { mode: 0o700 });
        // Check again after creation so neither chmod nor the temporary write follows a directory-link leaf.
        await assertCredentialDirectoryIsSafe(io, credentialPath);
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

/** Validates a serialized record, discarding anything outside the strict one-field schema. */
function parseStoredCredential(serialized: string): StoredCredential | undefined {
    const trimmed = serialized.trim();
    if (!trimmed) return undefined;
    try {
        return storedCredentialSchema.parse(JSON.parse(trimmed));
    } catch {
        return undefined;
    }
}
