import { createHash } from 'node:crypto';
import { constants, open } from 'node:fs/promises';
import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import type { CliCommandDependencies } from './cli-dependencies.ts';
import { CliExit, type CliNextStep } from './cli-errors.ts';
import type { CliIo } from './cli-io.ts';
import { writeDiscoveryPayload } from './cli-output.ts';
import { DEFAULT_ARTIFACT_READ_BYTES, isNodeErrorCode, isProcessBackedCliIo } from './command-output.ts';
import { decodeUtf8Prefix } from './utf8-prefix.ts';

const MAXIMUM_ARTIFACT_READ_BYTES = 65_536;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

interface ArtifactReadOptions {
    readonly maxBytes: number;
    readonly cursor: number;
    readonly sha256?: string;
    readonly format: 'json';
}

interface ArtifactContents {
    readonly contents: Buffer;
    readonly byteCount: number;
    readonly sha256: string;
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

    const artifact = isProcessBackedCliIo(dependencies.io)
        ? await readRealArtifact(resolvedPath, options.cursor, options.maxBytes)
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

    const decodedChunk = decodeArtifactChunk(artifact.contents, options.cursor);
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
                      '--format',
                      'json',
                  ],
              },
          ];
    const payload = {
        ok: true,
        artifact: {
            path: resolvedPath,
            format: path.extname(resolvedPath) === '.jsonl' ? 'jsonl' : 'json',
            byte_count: artifact.byteCount,
            sha256: artifact.sha256,
            expected_sha256: expectedSha256 ?? null,
            hash_valid: expectedSha256 === undefined ? null : true,
        },
        chunk: {
            cursor: options.cursor,
            byte_count: decodedChunk.byteCount,
            content: decodedChunk.content,
            next_cursor: complete ? null : nextCursor,
            complete,
        },
        next_steps: nextSteps,
    };
    writeDiscoveryPayload(dependencies.io, payload, true);
}

/** Reads and captures one artifact chunk through one O_NOFOLLOW pass, rejecting concurrent modification. */
async function readRealArtifact(artifactPath: string, cursor: number, maximumBytes: number): Promise<ArtifactContents> {
    let fileHandle;
    try {
        fileHandle = await open(artifactPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const initialStats = await fileHandle.stat();
        if (!initialStats.isFile()) {
            throw new CliExit(`Artifact path is not a regular file: ${artifactPath}`, 3, {
                code: 'CLI_ARTIFACT_NOT_REGULAR_FILE',
            });
        }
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
        const finalStats = await fileHandle.stat();
        if (initialStats.size !== finalStats.size || initialStats.mtimeMs !== finalStats.mtimeMs) {
            throw new CliExit(`Artifact changed while it was being read: ${artifactPath}`, 1, {
                code: 'CLI_ARTIFACT_CHANGED_DURING_READ',
            });
        }
        return {
            contents: Buffer.concat(capturedChunks),
            byteCount: initialStats.size,
            sha256: hash.digest('hex'),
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

/** Decodes one bounded chunk and rejects cursors or limits that split UTF-8 code points. */
function decodeArtifactChunk(chunk: Buffer, cursor: number): { readonly content: string; readonly byteCount: number } {
    const decoded = decodeUtf8Prefix(chunk, chunk.byteLength);
    if (decoded === undefined) {
        throw new CliExit('Artifact cursor does not start at a UTF-8 code point boundary', 3, {
            code: 'CLI_ARTIFACT_UTF8_BOUNDARY_INVALID',
            safeDetails: { cursor },
        });
    }
    return decoded;
}

/** Infers an expected digest from deterministic cache artifact filenames. */
function inferArtifactSha256(artifactPath: string): string | undefined {
    const result = /^([a-f0-9]{64})\.(?:json|jsonl)$/u.exec(path.basename(artifactPath));
    return result?.[1];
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
    const result = z.coerce.number().int().nonnegative().safeParse(value);
    if (!result.success) throw new InvalidArgumentError('cursor must be a non-negative integer');
    return result.data;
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
