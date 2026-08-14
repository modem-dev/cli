import { z } from 'zod';
import { CliExit } from './cli-errors.ts';
import type { CliIo } from './cli-io.ts';
import {
    assertRecoveryArtifactFresh,
    assertRecoveryInputSha256,
    createRecoveryInputReference,
    type RecoveryInputReference,
} from './recovery-input.ts';

const rawApiRecoveryManifestSchema = z.object({
    version: z.literal(1),
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string(),
    query: z.array(z.string()),
    headers: z.array(z.string()),
    body: z.string().optional(),
    idempotency_key: z.string().optional(),
    automatic_idempotency: z.boolean(),
});

/** Exact raw API request state stored outside stdout for executable recovery. */
export type RawApiRecoveryManifest = z.infer<typeof rawApiRecoveryManifestSchema>;

/** Stores a raw API request manifest in a mode-0600 digest-bound replay artifact. */
export async function createRawApiRecoveryManifest(
    io: CliIo,
    manifest: RawApiRecoveryManifest,
): Promise<RecoveryInputReference> {
    return createRecoveryInputReference(io, '-', JSON.stringify(manifest));
}

/** Loads and validates an exact raw API replay manifest before any request is sent. */
export async function readRawApiRecoveryManifest(
    io: CliIo,
    manifestPath: string,
    expectedSha256: string | undefined,
): Promise<RawApiRecoveryManifest> {
    if (expectedSha256 === undefined) {
        throw new CliExit('--replay-file requires --replay-sha256', 3, {
            code: 'CLI_API_REPLAY_SHA256_REQUIRED',
        });
    }
    await assertRecoveryArtifactFresh(io, manifestPath);
    let rawManifest: string;
    try {
        rawManifest = await io.readFile(manifestPath);
    } catch (cause) {
        throw new CliExit(`Raw API recovery manifest could not be read: ${manifestPath}`, 3, {
            code: 'CLI_API_REPLAY_FILE_UNREADABLE',
            cause,
        });
    }
    assertRecoveryInputSha256(rawManifest, expectedSha256, 'Raw API recovery manifest');
    let decodedManifest: unknown;
    try {
        decodedManifest = JSON.parse(rawManifest);
    } catch (cause) {
        throw new CliExit('Raw API recovery manifest is not valid JSON', 3, {
            code: 'CLI_API_REPLAY_JSON_INVALID',
            cause,
        });
    }
    const result = rawApiRecoveryManifestSchema.safeParse(decodedManifest);
    if (!result.success) {
        throw new CliExit('Raw API recovery manifest has an unsupported shape or version', 3, {
            code: 'CLI_API_REPLAY_MANIFEST_INVALID',
            safeDetails: { issues: result.error.issues.map(({ path, code }) => ({ path, code })) },
        });
    }
    return result.data;
}
