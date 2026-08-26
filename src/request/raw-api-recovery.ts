import path from 'node:path';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { isNodeErrorCode, isProcessBackedCliIo, resolveModemCacheDirectory } from '../output/command-output.ts';
import { assertTextWithinReadLimit, MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import { assertNoSymlinkOrJunctionAncestors } from '../safety/fs-containment.ts';
import {
    assertRecoveryArtifactFresh,
    assertRecoveryInputSha256,
    createRecoveryInputReference,
    removeRecoveryInputReference,
    resolveRecoveryCacheContainmentOptions,
    type RecoveryInputReference,
} from './recovery-input.ts';
import {
    MAX_API_REQUEST_HEADER_ENTRIES,
    MAX_API_REQUEST_HEADER_ENTRY_BYTES,
    MAX_API_REQUEST_HEADER_TOTAL_BYTES,
} from './request-headers.ts';

/** Maximum raw API replay manifest bytes accepted before JSON decoding. */
export const MAX_RAW_API_RECOVERY_MANIFEST_BYTES = 1024 * 1024;

/** Maximum UTF-8 bytes accepted in a raw API request path. */
export const MAX_RAW_API_RECOVERY_PATH_BYTES = 8 * 1024;

/** Maximum number of raw API query entries retained in a replay manifest. */
export const MAX_RAW_API_RECOVERY_QUERY_ENTRIES = 64;

/** Maximum UTF-8 bytes accepted in one raw API query entry. */
export const MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES = 4 * 1024;

/** Maximum cumulative UTF-8 bytes accepted across raw API query entries. */
export const MAX_RAW_API_RECOVERY_QUERY_TOTAL_BYTES = 32 * 1024;

/** Maximum UTF-8 bytes accepted in a raw API idempotency key. */
export const MAX_RAW_API_RECOVERY_IDEMPOTENCY_KEY_BYTES = 1024;

const MAX_RAW_API_RECOVERY_BODY_PATH_BYTES = 4 * 1024;
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

interface RawApiRecoveryCollectionCandidate {
    readonly query?: unknown;
    readonly headers?: unknown;
}

/** Raw request fields that must fit the private replay contract before execution. */
export interface RawApiRecoveryRequestBounds {
    readonly path: string;
    readonly query: readonly string[];
}

const rawApiRecoveryPathSchema = createUtf8BoundedStringSchema(MAX_RAW_API_RECOVERY_PATH_BYTES);
const rawApiRecoveryQueryEntrySchema = createUtf8BoundedStringSchema(MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES);
const rawApiRecoveryHeaderEntrySchema = createUtf8BoundedStringSchema(MAX_API_REQUEST_HEADER_ENTRY_BYTES);
const rawApiRecoveryIdempotencyKeySchema = createUtf8BoundedStringSchema(MAX_RAW_API_RECOVERY_IDEMPOTENCY_KEY_BYTES);

const rawApiRecoveryRequestBoundsSchema = z
    .object({
        path: rawApiRecoveryPathSchema,
        query: z.array(rawApiRecoveryQueryEntrySchema).max(MAX_RAW_API_RECOVERY_QUERY_ENTRIES),
    })
    .superRefine(assertRawApiRecoveryCollectionBytes);

const rawApiRecoveryManifestFields = {
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: rawApiRecoveryPathSchema,
    query: z.array(rawApiRecoveryQueryEntrySchema).max(MAX_RAW_API_RECOVERY_QUERY_ENTRIES),
    headers: z.array(rawApiRecoveryHeaderEntrySchema).max(MAX_API_REQUEST_HEADER_ENTRIES),
    idempotency_key: rawApiRecoveryIdempotencyKeySchema.optional(),
    automatic_idempotency: z.boolean(),
};

const rawApiRecoveryManifestSchema = z
    .object({
        version: z.literal(1),
        ...rawApiRecoveryManifestFields,
        body: createUtf8BoundedStringSchema(MAX_REQUEST_INPUT_BYTES).optional(),
    })
    .strict()
    .superRefine(assertRawApiRecoveryCollectionBytes);

const storedRawApiRecoveryManifestSchema = z.discriminatedUnion('version', [
    rawApiRecoveryManifestSchema,
    z
        .object({
            version: z.literal(2),
            ...rawApiRecoveryManifestFields,
            body_reference: z
                .object({
                    path: createUtf8BoundedStringSchema(MAX_RAW_API_RECOVERY_BODY_PATH_BYTES),
                    sha256: sha256Schema,
                })
                .strict()
                .optional(),
        })
        .strict()
        .superRefine(assertRawApiRecoveryCollectionBytes),
]);

/** Exact raw API request state reconstructed from a bounded replay manifest and optional body sidecar. */
export type RawApiRecoveryManifest = z.infer<typeof rawApiRecoveryManifestSchema>;

/** A validated raw API replay plus cache-contained artifacts eligible for explicitly authorized cleanup. */
export interface RawApiRecoveryReplay {
    readonly manifest: RawApiRecoveryManifest;
    readonly secureArtifactPaths: readonly string[];
}

/** Refuses raw requests that cannot fit the bounded replay contract used after ambiguous mutations. */
export function assertRawApiRecoveryRequestBounds(request: RawApiRecoveryRequestBounds): void {
    if (request.query.length > MAX_RAW_API_RECOVERY_QUERY_ENTRIES) {
        throwRawApiRequestBoundsExceeded([
            {
                path: ['query'],
                code: 'too_big',
            },
        ]);
    }
    const result = rawApiRecoveryRequestBoundsSchema.safeParse(request);
    if (!result.success) {
        throwRawApiRequestBoundsExceeded(result.error.issues.map(({ path, code }) => ({ path, code })));
    }
}

/** Stores a bounded request envelope and its body in separate mode-0600 digest-bound artifacts. */
export async function createRawApiRecoveryManifest(io: CliIo, manifest: RawApiRecoveryManifest): Promise<RecoveryInputReference> {
    const parsedManifest = rawApiRecoveryManifestSchema.safeParse(manifest);
    if (!parsedManifest.success) throwInvalidRawApiRecoveryManifest(parsedManifest.error);

    let bodyReference: RecoveryInputReference | undefined;
    try {
        if (parsedManifest.data.body !== undefined) {
            bodyReference = await createRecoveryInputReference(io, '-', parsedManifest.data.body);
        }
        const { body: _body, ...requestFields } = parsedManifest.data;
        const storedManifest = {
            ...requestFields,
            version: 2 as const,
            body_reference:
                bodyReference === undefined ? undefined : { path: bodyReference.argument.slice(1), sha256: bodyReference.sha256 },
        };
        return await createRecoveryInputReference(io, '-', JSON.stringify(storedManifest), {
            cleanupReferences: bodyReference === undefined ? [] : [bodyReference],
        });
    } catch (cause) {
        if (bodyReference !== undefined) await removeRecoveryInputReference(io, bodyReference).catch(() => undefined);
        throw cause;
    }
}

/** Loads and validates an exact raw API replay manifest before any request is sent. */
export async function readRawApiRecoveryManifest(
    io: CliIo,
    manifestPath: string,
    expectedSha256: string | undefined,
): Promise<RawApiRecoveryManifest> {
    return (await readRawApiRecoveryReplay(io, manifestPath, expectedSha256)).manifest;
}

/** Loads a raw API replay and records cache-contained artifacts eligible for explicitly authorized cleanup. */
export async function readRawApiRecoveryReplay(
    io: CliIo,
    manifestPath: string,
    expectedSha256: string | undefined,
): Promise<RawApiRecoveryReplay> {
    if (expectedSha256 === undefined) {
        throw new CliExit('--replay-file requires --replay-sha256', 3, {
            code: 'CLI_API_REPLAY_SHA256_REQUIRED',
        });
    }
    await assertRecoveryArtifactFresh(io, manifestPath);
    const rawManifest = await readRawApiRecoveryFile(
        io,
        manifestPath,
        MAX_RAW_API_RECOVERY_MANIFEST_BYTES,
        'Raw API recovery manifest',
        'CLI_API_REPLAY_FILE_UNREADABLE',
    );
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
    // SAFETY: Object boxes JSON primitives and exposes only the two explicitly named preflight fields.
    const collectionCandidate = Object(decodedManifest) as RawApiRecoveryCollectionCandidate;
    assertRawApiRecoveryCollectionCardinality(collectionCandidate);
    const result = storedRawApiRecoveryManifestSchema.safeParse(decodedManifest);
    if (!result.success) throwInvalidRawApiRecoveryManifest(result.error);

    const secureManifestPath = resolveSecureRawApiRecoveryArtifactPath(io, manifestPath);
    if (result.data.version === 1) {
        return {
            manifest: result.data,
            secureArtifactPaths: secureManifestPath === undefined ? [] : [secureManifestPath],
        };
    }

    const { body_reference: bodyReference, ...storedRequestFields } = result.data;
    const manifest: RawApiRecoveryManifest = { ...storedRequestFields, version: 1 };
    if (bodyReference === undefined) {
        return {
            manifest,
            secureArtifactPaths: secureManifestPath === undefined ? [] : [secureManifestPath],
        };
    }

    await assertRecoveryArtifactFresh(io, bodyReference.path);
    const body = await readRawApiRecoveryFile(
        io,
        bodyReference.path,
        MAX_REQUEST_INPUT_BYTES,
        'Raw API recovery body',
        'CLI_API_REPLAY_BODY_UNREADABLE',
    );
    assertRecoveryInputSha256(body, bodyReference.sha256, 'Raw API recovery body');
    const secureBodyPath = resolveSecureRawApiRecoveryArtifactPath(io, bodyReference.path);
    return {
        manifest: { ...manifest, body },
        secureArtifactPaths:
            secureManifestPath === undefined ? [] : [...(secureBodyPath === undefined ? [] : [secureBodyPath]), secureManifestPath],
    };
}

/** Removes validated Modem cache artifacts after replay consumption and request output succeed. */
export async function removeRawApiRecoveryReplay(io: CliIo, replay: RawApiRecoveryReplay): Promise<void> {
    const cleanupFailures: unknown[] = [];
    for (const artifactPath of replay.secureArtifactPaths) {
        try {
            if (isProcessBackedCliIo(io)) {
                await assertNoSymlinkOrJunctionAncestors(artifactPath, resolveRecoveryCacheContainmentOptions(io));
            }
            await io.removeFile(artifactPath);
        } catch (cause) {
            if (!isNodeErrorCode(cause, 'ENOENT')) cleanupFailures.push(cause);
        }
    }
    if (cleanupFailures.length > 0) throw cleanupFailures[0];
}

/** Resolves cache-contained replay paths without treating their location as proof of ownership. */
function resolveSecureRawApiRecoveryArtifactPath(io: CliIo, artifactPath: string): string | undefined {
    const replayDirectory = path.resolve(resolveModemCacheDirectory(io), 'replay');
    const resolvedArtifactPath = path.resolve(io.cwd(), artifactPath);
    return path.dirname(resolvedArtifactPath) === replayDirectory ? resolvedArtifactPath : undefined;
}

/** Creates a string schema whose limit is measured in UTF-8 bytes instead of UTF-16 code units. */
function createUtf8BoundedStringSchema(maximumBytes: number): z.ZodString {
    return z.string().refine((value) => Buffer.byteLength(value) <= maximumBytes, {
        message: `String exceeded the ${maximumBytes}-byte UTF-8 limit`,
    });
}

/** Adds cumulative byte issues after array cardinality has already been bounded. */
function assertRawApiRecoveryCollectionBytes(
    manifest: { readonly query: readonly string[]; readonly headers?: readonly string[] },
    context: z.RefinementCtx,
): void {
    addCumulativeByteIssue(manifest.query, MAX_RAW_API_RECOVERY_QUERY_TOTAL_BYTES, ['query'], context);
    if (manifest.headers !== undefined) {
        addCumulativeByteIssue(manifest.headers, MAX_API_REQUEST_HEADER_TOTAL_BYTES, ['headers'], context);
    }
}

/** Reports one stable Zod issue when a bounded collection exceeds its cumulative UTF-8 budget. */
function addCumulativeByteIssue(
    entries: readonly string[],
    maximumBytes: number,
    issuePath: readonly PropertyKey[],
    context: z.RefinementCtx,
): void {
    let totalBytes = 0;
    for (const entry of entries) {
        totalBytes += Buffer.byteLength(entry);
        if (totalBytes <= maximumBytes) continue;
        context.addIssue({ code: 'custom', path: [...issuePath], message: `Entries exceeded the ${maximumBytes}-byte UTF-8 limit` });
        return;
    }
}

/** Rejects oversized arrays before Zod walks and copies every attacker-controlled element. */
function assertRawApiRecoveryCollectionCardinality(decodedManifest: RawApiRecoveryCollectionCandidate): void {
    const limits = [
        ['query', decodedManifest.query, MAX_RAW_API_RECOVERY_QUERY_ENTRIES],
        ['headers', decodedManifest.headers, MAX_API_REQUEST_HEADER_ENTRIES],
    ] as const;
    for (const [field, entries, maximumEntries] of limits) {
        if (!Array.isArray(entries) || entries.length <= maximumEntries) continue;
        throw new CliExit('Raw API recovery manifest has an unsupported shape or version', 3, {
            code: 'CLI_API_REPLAY_MANIFEST_INVALID',
            safeDetails: { issues: [{ path: [field], code: 'too_big' }] },
        });
    }
}

/** Maps schema failures onto the stable raw replay refusal without retaining attacker-controlled values. */
function throwInvalidRawApiRecoveryManifest(error: z.ZodError): never {
    throw new CliExit('Raw API recovery manifest has an unsupported shape or version', 3, {
        code: 'CLI_API_REPLAY_MANIFEST_INVALID',
        safeDetails: { issues: error.issues.map(({ path, code }) => ({ path, code })) },
    });
}

/** Maps live request bounds onto a stable preflight error without retaining caller values. */
function throwRawApiRequestBoundsExceeded(issues: readonly { readonly path: PropertyKey[]; readonly code: string }[]): never {
    throw new CliExit('Raw API request exceeds the bounded recovery contract', 3, {
        code: 'CLI_API_REQUEST_BOUNDS_EXCEEDED',
        safeDetails: { issues },
    });
}

/** Reads one replay file through the IO boundary while preserving its no-follow limit errors. */
async function readRawApiRecoveryFile(
    io: CliIo,
    filePath: string,
    maximumBytes: number,
    subject: string,
    unreadableCode: string,
): Promise<string> {
    try {
        const contents = await io.readFile(filePath, { maxBytes: maximumBytes });
        return assertTextWithinReadLimit(contents, { maxBytes: maximumBytes });
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw new CliExit(`${subject} could not be read: ${filePath}`, 3, {
            code: unreadableCode,
            cause,
        });
    }
}
