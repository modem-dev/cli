import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { constants, open } from 'node:fs/promises';
import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { writeDiscoveryPayload } from '../output/cli-output.ts';
import { DEFAULT_ARTIFACT_READ_BYTES, isNodeErrorCode, isProcessBackedCliIo } from '../output/command-output.ts';
import { decodeUtf8Prefix } from '../safety/utf8-prefix.ts';

const MAXIMUM_ARTIFACT_READ_BYTES = 65_536;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const verifiedIdentitySchema = z.strictObject({
    version: z.literal(1),
    path: z.string(),
    dev: z.string().regex(/^\d+$/u),
    ino: z.string().regex(/^\d+$/u),
    size: z.string().regex(/^\d+$/u),
    mtime_ns: z.string().regex(/^\d+$/u),
    ctime_ns: z.string().regex(/^\d+$/u),
    sha256: sha256Schema,
});
type ArtifactFormat = 'json' | 'jsonl' | 'raw';
type VerifiedArtifactIdentity = z.infer<typeof verifiedIdentitySchema>;

interface ArtifactReadOptions {
    readonly maxBytes: number;
    readonly cursor: number;
    readonly sha256?: string;
    readonly format: 'json';
    readonly artifactFormat?: ArtifactFormat;
    readonly verifiedIdentity?: string;
}

interface ArtifactContents {
    readonly contents: Buffer;
    readonly byteCount: number;
    readonly sha256: string;
    readonly verifiedIdentity?: string;
}

interface DecodedArtifactChunk {
    readonly content: string;
    readonly byteCount: number;
    readonly encoding: 'base64' | 'utf8';
}

/** Registers bounded, integrity-aware reads for CLI output artifacts. */
export function registerArtifactCommand(program: Command, dependencies: CliCommandDependencies): void {
    const artifact = program.command('artifact').description('Read CLI output artifacts without flooding agent context');
    artifact.action(() => artifact.outputHelp());

    artifact
        .command('read')
        .description('Read one bounded artifact chunk and report integrity and continuation metadata')
        .argument('<path>', 'artifact or explicit output path')
        .option('--max-bytes <number>', 'maximum source bytes to return', parseArtifactMaximumBytes, DEFAULT_ARTIFACT_READ_BYTES)
        .option('--cursor <number>', 'zero-based byte cursor', parseArtifactCursor, 0)
        .option('--sha256 <hash>', 'expected full-file SHA-256 digest', parseArtifactSha256)
        .option('--artifact-format <format>', 'source artifact format: json, jsonl, or raw', parseArtifactSourceFormat)
        .option('--verified-identity <receipt>', 'file identity emitted by the preceding verified chunk')
        .option('--format <format>', 'machine-readable output format (json)', parseArtifactFormat, 'json')
        .action(async (artifactPath: string, options: ArtifactReadOptions) => {
            await readArtifactChunk(artifactPath, options, dependencies);
        });
}

/** Reads and hashes an artifact through one no-follow descriptor before emitting a bounded UTF-8 chunk. */
async function readArtifactChunk(artifactPath: string, options: ArtifactReadOptions, dependencies: CliCommandDependencies): Promise<void> {
    const resolvedPath = path.resolve(dependencies.io.cwd(), artifactPath);
    const state = await dependencies.io.inspectPath(resolvedPath);
    if (state.kind === 'symlink') {
        throw new CliExit(`Artifact path is a symlink and was not followed: ${resolvedPath}`, 3, {
            code: 'CLI_ARTIFACT_SYMLINK_REJECTED',
            safeDetails: { path: resolvedPath },
        });
    }
    if (state.kind === 'missing' || state.kind === 'directory') {
        throw new CliExit(`Artifact file could not be read: ${resolvedPath}`, 4, {
            code: 'CLI_ARTIFACT_NOT_FOUND',
            safeDetails: { path: resolvedPath },
        });
    }

    const artifactFormat = options.artifactFormat ?? inferArtifactFormat(resolvedPath);
    if (options.verifiedIdentity !== undefined && options.sha256 === undefined) {
        throw new CliExit('Artifact verified identity requires the SHA-256 established by the first read', 3, {
            code: 'CLI_ARTIFACT_VERIFIED_IDENTITY_REQUIRES_SHA256',
        });
    }
    const artifact = isProcessBackedCliIo(dependencies.io)
        ? await readRealArtifact(resolvedPath, options.cursor, options.maxBytes, options.verifiedIdentity)
        : readInMemoryArtifact(await readTestArtifact(dependencies.io, resolvedPath), options.cursor, options.maxBytes);
    if (options.cursor > artifact.byteCount) {
        throw new CliExit(`Artifact cursor exceeds the file size: ${options.cursor}`, 3, {
            code: 'CLI_ARTIFACT_CURSOR_OUT_OF_RANGE',
            safeDetails: { cursor: options.cursor, byte_count: artifact.byteCount },
        });
    }

    const expectedSha256 = options.sha256 ?? inferArtifactSha256(resolvedPath);
    if (expectedSha256 !== undefined && expectedSha256 !== artifact.sha256) {
        throw new CliExit('Artifact SHA-256 validation failed', 1, {
            code: 'CLI_ARTIFACT_HASH_MISMATCH',
            safeDetails: { path: resolvedPath, expected_sha256: expectedSha256, actual_sha256: artifact.sha256 },
        });
    }

    const decodedChunk = decodeArtifactChunk(artifact.contents, options.cursor, artifactFormat);
    const nextCursor = options.cursor + decodedChunk.byteCount;
    const complete = nextCursor >= artifact.byteCount;
    const nextSteps: CliNextStep[] = complete
        ? []
        : [
              {
                  action: 'read_next_artifact_chunk',
                  argv: [
                      'modem',
                      'artifact',
                      'read',
                      resolvedPath,
                      '--max-bytes',
                      String(options.maxBytes),
                      '--cursor',
                      String(nextCursor),
                      '--sha256',
                      artifact.sha256,
                      '--artifact-format',
                      artifactFormat,
                      ...(artifact.verifiedIdentity === undefined ? [] : ['--verified-identity', artifact.verifiedIdentity]),
                      '--format',
                      'json',
                  ],
              },
          ];
    const payload = {
        ok: true,
        artifact: {
            path: resolvedPath,
            format: artifactFormat,
            byte_count: artifact.byteCount,
            sha256: artifact.sha256,
            expected_sha256: expectedSha256 ?? null,
            hash_valid: expectedSha256 === undefined ? null : true,
        },
        chunk: {
            cursor: options.cursor,
            byte_count: decodedChunk.byteCount,
            content: decodedChunk.content,
            encoding: decodedChunk.encoding,
            next_cursor: complete ? null : nextCursor,
            complete,
        },
        next_steps: nextSteps,
    };
    writeDiscoveryPayload(dependencies.io, payload, true);
}

/**
 * Reads and hashes one artifact through one O_NOFOLLOW pass.
 * Caller-supplied verified-identity receipts constrain expected path/inode continuity, never digest trust —
 * full-file SHA-256 is always computed from this descriptor before hash_valid can become true.
 */
async function readRealArtifact(
    artifactPath: string,
    cursor: number,
    maximumBytes: number,
    encodedIdentity?: string,
): Promise<ArtifactContents> {
    const identity = encodedIdentity === undefined ? undefined : parseVerifiedArtifactIdentity(encodedIdentity, artifactPath);
    let fileHandle;
    try {
        fileHandle = await open(artifactPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const initialStats = await fileHandle.stat({ bigint: true });
        if (!initialStats.isFile()) {
            throw new CliExit(`Artifact path is not a regular file: ${artifactPath}`, 3, {
                code: 'CLI_ARTIFACT_NOT_REGULAR_FILE',
            });
        }
        if (identity !== undefined && !statsMatchVerifiedIdentity(initialStats, identity)) {
            throw new CliExit(`Artifact changed since its SHA-256 validation: ${artifactPath}`, 1, {
                code: 'CLI_ARTIFACT_CHANGED_SINCE_VALIDATION',
            });
        }
        const byteCount = bigintFileSizeToNumber(initialStats.size, artifactPath);
        const hash = createHash('sha256');
        const capturedChunks: Buffer[] = [];
        let bytesRead = 0;
        const chunkEndCursor = cursor + maximumBytes;
        for await (const streamChunk of fileHandle.createReadStream({ autoClose: false, start: 0 })) {
            const chunk = Buffer.isBuffer(streamChunk) ? streamChunk : Buffer.from(streamChunk);
            hash.update(chunk);
            const chunkEnd = bytesRead + chunk.byteLength;
            const captureStart = Math.max(cursor, bytesRead);
            const captureEnd = Math.min(chunkEndCursor, chunkEnd);
            if (captureStart < captureEnd) capturedChunks.push(chunk.subarray(captureStart - bytesRead, captureEnd - bytesRead));
            bytesRead = chunkEnd;
        }
        const finalStats = await fileHandle.stat({ bigint: true });
        if (identity !== undefined) {
            if (!statsMatchVerifiedIdentity(finalStats, identity)) {
                throw new CliExit(`Artifact changed while its verified chunk was being read: ${artifactPath}`, 1, {
                    code: 'CLI_ARTIFACT_CHANGED_DURING_READ',
                });
            }
        } else if (!sameArtifactStats(initialStats, finalStats)) {
            throw new CliExit(`Artifact changed while it was being read: ${artifactPath}`, 1, {
                code: 'CLI_ARTIFACT_CHANGED_DURING_READ',
            });
        }
        const sha256 = hash.digest('hex');
        return {
            contents: Buffer.concat(capturedChunks),
            byteCount,
            sha256,
            verifiedIdentity: encodeVerifiedArtifactIdentity({
                version: 1,
                path: artifactPath,
                dev: initialStats.dev.toString(),
                ino: initialStats.ino.toString(),
                size: initialStats.size.toString(),
                mtime_ns: initialStats.mtimeNs.toString(),
                ctime_ns: initialStats.ctimeNs.toString(),
                sha256,
            }),
        };
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        if (isNodeErrorCode(cause, 'ELOOP')) {
            throw new CliExit(`Artifact path is a symlink and was not followed: ${artifactPath}`, 3, {
                code: 'CLI_ARTIFACT_SYMLINK_REJECTED',
            });
        }
        throw new CliExit(`Artifact file could not be read: ${artifactPath}`, 4, {
            code: 'CLI_ARTIFACT_READ_FAILED',
            cause,
        });
    } finally {
        await fileHandle?.close();
    }
}

/** Reads a fake-IO artifact for deterministic command tests. */
async function readTestArtifact(io: CliIo, artifactPath: string): Promise<Buffer> {
    try {
        return Buffer.from(await io.readFile(artifactPath));
    } catch (cause) {
        throw new CliExit(`Artifact file could not be read: ${artifactPath}`, 4, {
            code: 'CLI_ARTIFACT_READ_FAILED',
            cause,
        });
    }
}

/** Computes stable full-file artifact metadata from bytes already read through the safe boundary. */
function readInMemoryArtifact(contents: Buffer, cursor: number, maximumBytes: number): ArtifactContents {
    return {
        contents: contents.subarray(cursor, cursor + maximumBytes),
        byteCount: contents.byteLength,
        sha256: createHash('sha256').update(contents).digest('hex'),
    };
}

/** Encodes raw bytes as base64 and decodes JSON/JSONL only at complete UTF-8 boundaries. */
function decodeArtifactChunk(chunk: Buffer, cursor: number, artifactFormat: ArtifactFormat): DecodedArtifactChunk {
    if (artifactFormat === 'raw') return { content: chunk.toString('base64'), byteCount: chunk.byteLength, encoding: 'base64' };
    const decoded = decodeUtf8Prefix(chunk, chunk.byteLength);
    if (decoded === undefined) {
        throw new CliExit('Artifact cursor does not start at a UTF-8 code point boundary', 3, {
            code: 'CLI_ARTIFACT_UTF8_BOUNDARY_INVALID',
            safeDetails: { cursor },
        });
    }
    return { ...decoded, encoding: 'utf8' };
}

/** Encodes first-pass SHA-256 and immutable file identity into continuation argv. */
function encodeVerifiedArtifactIdentity(identity: VerifiedArtifactIdentity): string {
    return Buffer.from(JSON.stringify(identity)).toString('base64url');
}

/** Parses and path-binds the identity receipt emitted by an earlier full-file validation pass. */
function parseVerifiedArtifactIdentity(encodedIdentity: string, artifactPath: string): VerifiedArtifactIdentity {
    try {
        if (!/^[A-Za-z0-9_-]{1,4096}$/u.test(encodedIdentity)) throw new Error('invalid base64url');
        const identity = verifiedIdentitySchema.parse(JSON.parse(Buffer.from(encodedIdentity, 'base64url').toString('utf8')));
        if (identity.path !== artifactPath) throw new Error('path mismatch');
        return identity;
    } catch (cause) {
        throw new CliExit('Artifact verified identity receipt is invalid for this path', 3, {
            code: 'CLI_ARTIFACT_VERIFIED_IDENTITY_INVALID',
            cause,
        });
    }
}

/** Matches the descriptor identity and timestamps that a same-file write necessarily changes. */
function statsMatchVerifiedIdentity(stats: BigIntStats, identity: VerifiedArtifactIdentity): boolean {
    return (
        stats.dev.toString() === identity.dev &&
        stats.ino.toString() === identity.ino &&
        stats.size.toString() === identity.size &&
        stats.mtimeNs.toString() === identity.mtime_ns &&
        stats.ctimeNs.toString() === identity.ctime_ns
    );
}

/** Compares all identity-bearing stat fields before accepting one full-file hash pass. */
function sameArtifactStats(initial: BigIntStats, final: BigIntStats): boolean {
    return (
        initial.dev === final.dev &&
        initial.ino === final.ino &&
        initial.size === final.size &&
        initial.mtimeNs === final.mtimeNs &&
        initial.ctimeNs === final.ctimeNs
    );
}

/** Refuses filesystem sizes that cannot be represented as exact JavaScript byte cursors. */
function bigintFileSizeToNumber(size: bigint, artifactPath: string): number {
    if (size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new CliExit(`Artifact is too large for an exact byte cursor: ${artifactPath}`, 3, {
            code: 'CLI_ARTIFACT_TOO_LARGE',
        });
    }
    return Number(size);
}

/** Infers an expected digest from deterministic cache artifact filenames. */
function inferArtifactSha256(artifactPath: string): string | undefined {
    const result = /^([a-f0-9]{64})\.(?:json|jsonl)$/u.exec(path.basename(artifactPath));
    return result?.[1];
}

/** Infers conventional JSON/JSONL/raw extensions when no receipt supplied the source format. */
function inferArtifactFormat(artifactPath: string): ArtifactFormat {
    const extension = path.extname(artifactPath).toLowerCase();
    if (extension === '.jsonl') return 'jsonl';
    if (extension === '.raw') return 'raw';
    return 'json';
}

/** Validates the bounded artifact chunk size. */
function parseArtifactMaximumBytes(value: string): number {
    const result = z.coerce.number().int().min(4).max(MAXIMUM_ARTIFACT_READ_BYTES).safeParse(value);
    if (!result.success) {
        throw new InvalidArgumentError(`max-bytes must be an integer from 4 through ${MAXIMUM_ARTIFACT_READ_BYTES}`);
    }
    return result.data;
}

/** Validates a zero-based artifact byte cursor. */
function parseArtifactCursor(value: string): number {
    const result = z.coerce.number().int().nonnegative().safe().safeParse(value);
    if (!result.success) throw new InvalidArgumentError('cursor must be a non-negative integer');
    return result.data;
}

/** Validates the source format independently from the JSON command envelope format. */
function parseArtifactSourceFormat(value: string): ArtifactFormat {
    if (value === 'json' || value === 'jsonl' || value === 'raw') return value;
    throw new InvalidArgumentError('artifact-format must be json, jsonl, or raw');
}

/** Validates a lowercase SHA-256 integrity value. */
function parseArtifactSha256(value: string): string {
    const result = sha256Schema.safeParse(value);
    if (!result.success) throw new InvalidArgumentError('sha256 must be 64 lowercase hexadecimal characters');
    return result.data;
}

/** Restricts artifact output to the single structured format. */
function parseArtifactFormat(value: string): 'json' {
    if (value !== 'json') throw new InvalidArgumentError('artifact format must be json');
    return value;
}
