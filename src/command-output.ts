import { createHash, randomUUID } from 'node:crypto';
import { constants, link, lstat, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CliExit, type CliNextStep } from './cli-errors.ts';
import type { CliIo } from './cli-io.ts';
import { writeSuccessfulCliResponse, type CliOutputFormat } from './cli-output.ts';
import type { CliHttpResponse } from './http-transport.ts';

const DEFAULT_OUTPUT_BUDGET_BYTES = 40_000;
/** Default chunk size for `modem artifact read`, also baked into the continuation argv this module emits. */
export const DEFAULT_ARTIFACT_READ_BYTES = 16_384;
const positiveIntegerSchema = z.coerce.number().int().positive();

/** Options for rendering, externalizing, or streaming one successful command payload. */
export interface CommandPayloadOptions {
    readonly payload: unknown;
    readonly response: CliHttpResponse;
    readonly format?: CliOutputFormat;
    readonly outputFile?: string;
    readonly itemCount?: number;
    readonly pagination?: {
        readonly totalCount: number;
        readonly page: number;
        readonly limit: number;
        readonly pagesFetched: number;
        readonly complete: boolean;
    };
    readonly jsonLines?: readonly unknown[];
    /**
     * Recovery steps appended to the receipt when the payload is written somewhere the caller cannot see.
     *
     * A command whose payload carries its own `next_steps` still owes them to a caller reading only stdout.
     */
    readonly nextSteps?: readonly CliNextStep[];
}

/** Receipt returned when output is deliberately written outside agent context. */
export interface CliOutputReceipt {
    readonly path: string;
    readonly format: 'json' | 'jsonl';
    readonly item_count?: number;
    readonly total_count?: number;
    readonly page?: number;
    readonly limit?: number;
    readonly pages_fetched?: number;
    readonly complete?: boolean;
    readonly byte_count: number;
    readonly sha256: string;
    readonly automatic: boolean;
    readonly next_steps: readonly CliNextStep[];
}

/** Output failures decided by local state alone, so a command can refuse them before it performs a side effect. */
const OUTPUT_DESTINATION_FAILURE_CODES = new Set([
    'CLI_OUTPUT_BUDGET_INVALID',
    'CLI_OUTPUT_EXISTS',
    'CLI_OUTPUT_SYMLINK_REJECTED',
    'CLI_OUTPUT_WRITE_FAILED',
]);

/** True when a failure came from the output destination rather than from the request the command sent. */
export function isCliOutputDestinationFailure(error: unknown): error is CliExit {
    return error instanceof CliExit && OUTPUT_DESTINATION_FAILURE_CODES.has(error.code);
}

/**
 * Refuses a doomed output destination before the caller sends anything.
 *
 * A mutation that lands and then fails to write its own receipt is indistinguishable from one that never
 * ran, so every locally decidable output failure has to be raised while the request is still unsent. The
 * real write keeps its own no-follow, O_EXCL checks: this is an early refusal, never the only one.
 */
export async function assertCommandOutputWritable(io: CliIo, outputFile: string | undefined): Promise<void> {
    parseOutputBudget(io.env.MODEM_OUTPUT_BUDGET_BYTES);
    if (outputFile === undefined) return;

    const outputPath = path.resolve(io.cwd(), outputFile);
    let state: string;
    try {
        state = isProcessBackedCliIo(io) ? await inspectRealOutputPath(outputPath) : (await io.inspectPath(outputPath)).kind;
    } catch {
        // An undecidable destination is not a predictable refusal; leave it to the write itself to report.
        return;
    }
    if (state === 'symlink') throw createOutputSymlinkError(outputPath);
    if (state !== 'missing') throw createOutputExistsError(outputPath);
}

/** Writes one payload inline, to an explicit file, or to a deterministic cache artifact when it exceeds budget. */
export async function writeBoundedCommandPayload(io: CliIo, options: CommandPayloadOptions): Promise<void> {
    const effectiveFormat = options.format ?? (io.stdoutIsTTY ? 'pretty' : 'json');
    const serialized = serializeCommandPayload(options.payload, effectiveFormat, options.jsonLines);
    const byteCount = Buffer.byteLength(serialized);
    const outputBudget = parseOutputBudget(io.env.MODEM_OUTPUT_BUDGET_BYTES);
    const shouldCreateArtifact = options.outputFile === undefined && effectiveFormat !== 'jsonl' && byteCount > outputBudget;

    if (options.outputFile !== undefined || shouldCreateArtifact) {
        const extension = effectiveFormat === 'jsonl' ? 'jsonl' : 'json';
        const sha256 = createHash('sha256').update(serialized).digest('hex');
        const outputPath = options.outputFile
            ? path.resolve(io.cwd(), options.outputFile)
            : path.join(resolveModemCacheDirectory(io), 'artifacts', `${sha256}.${extension}`);
        try {
            await io.mkdir(path.dirname(outputPath));
            await writeSecureCommandOutput(io, outputPath, serialized, shouldCreateArtifact);
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            throw new CliExit(`CLI output file could not be written: ${outputPath}`, 1, {
                code: 'CLI_OUTPUT_WRITE_FAILED',
                cause,
            });
        }

        const receipt: CliOutputReceipt = {
            path: outputPath,
            format: extension,
            ...(options.itemCount === undefined ? {} : { item_count: options.itemCount }),
            ...(options.pagination === undefined
                ? {}
                : {
                      total_count: options.pagination.totalCount,
                      page: options.pagination.page,
                      limit: options.pagination.limit,
                      pages_fetched: options.pagination.pagesFetched,
                      complete: options.pagination.complete,
                  }),
            byte_count: byteCount,
            sha256,
            automatic: shouldCreateArtifact,
            next_steps: [
                {
                    action: 'read_output_artifact',
                    argv: [
                        'modem',
                        'artifact',
                        'read',
                        outputPath,
                        '--max-bytes',
                        String(DEFAULT_ARTIFACT_READ_BYTES),
                        '--cursor',
                        '0',
                        '--sha256',
                        sha256,
                        '--format',
                        'json',
                    ],
                },
                ...(options.nextSteps ?? []),
            ],
        };
        io.writeStdout(`${JSON.stringify(receipt)}\n`);
        writeResponseMetadata(io, options.response);
        return;
    }

    // The file copy stays byte-exact for its receipt SHA-256; stdout needs the terminator itself.
    if (serialized) io.writeStdout(serialized.endsWith('\n') ? serialized : `${serialized}\n`);
    writeResponseMetadata(io, options.response);
}

/** Creates a mode-0600 output without following or replacing the destination; deterministic artifacts may be reused by hash. */
async function writeSecureCommandOutput(
    io: CliIo,
    outputPath: string,
    contents: string,
    allowIdenticalExistingArtifact: boolean,
): Promise<void> {
    if (!isProcessBackedCliIo(io)) {
        const state = await io.inspectPath(outputPath);
        if (state.kind !== 'missing') {
            if (state.kind === 'symlink') throw createOutputSymlinkError(outputPath);
            if (allowIdenticalExistingArtifact && (await io.readFile(outputPath)) === contents) return;
            throw createOutputExistsError(outputPath);
        }
        await io.writeFile(outputPath, contents, { mode: 0o600 });
        return;
    }

    const temporaryPath = `${outputPath}.tmp-${process.pid}-${randomUUID()}`;
    let fileHandle;
    try {
        fileHandle = await open(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await fileHandle.writeFile(contents, { encoding: 'utf8' });
        await fileHandle.sync();
        await fileHandle.close();
        fileHandle = undefined;
        await link(temporaryPath, outputPath);
    } catch (error) {
        if (isNodeErrorCode(error, 'EEXIST') || isNodeErrorCode(error, 'ELOOP')) {
            const state = await inspectRealOutputPath(outputPath);
            if (state === 'symlink') throw createOutputSymlinkError(outputPath);
            if (allowIdenticalExistingArtifact && state === 'file') {
                const existingHandle = await open(outputPath, constants.O_RDONLY | constants.O_NOFOLLOW);
                try {
                    const existing = await existingHandle.readFile({ encoding: 'utf8' });
                    if (existing === contents) return;
                } finally {
                    await existingHandle.close();
                }
            }
            throw createOutputExistsError(outputPath);
        }
        throw error;
    } finally {
        await fileHandle?.close();
        await unlink(temporaryPath).catch((error: unknown) => {
            if (!isNodeErrorCode(error, 'ENOENT')) throw error;
        });
    }
}

/** Uses the exact process environment identity to select the real filesystem's no-follow implementation. */
export function isProcessBackedCliIo(io: CliIo): boolean {
    return io.env === process.env;
}

/** Classifies an existing real output target without following its final symlink. */
async function inspectRealOutputPath(outputPath: string): Promise<'file' | 'symlink' | 'other' | 'missing'> {
    try {
        const stats = await lstat(outputPath);
        if (stats.isSymbolicLink()) return 'symlink';
        if (stats.isFile()) return 'file';
        return 'other';
    } catch (error) {
        if (isNodeErrorCode(error, 'ENOENT')) return 'missing';
        throw error;
    }
}

/** Creates the stable refusal for an existing output path. */
function createOutputExistsError(outputPath: string): CliExit {
    return new CliExit(`CLI output path already exists and was not replaced: ${outputPath}`, 3, {
        code: 'CLI_OUTPUT_EXISTS',
        safeDetails: { path: outputPath },
    });
}

/** Creates the stable refusal for a symlink output target. */
function createOutputSymlinkError(outputPath: string): CliExit {
    return new CliExit(`CLI output path is a symlink and was not followed: ${outputPath}`, 3, {
        code: 'CLI_OUTPUT_SYMLINK_REJECTED',
        safeDetails: { path: outputPath },
    });
}

/** Narrows filesystem failures by their stable Node error code. */
export function isNodeErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
    return error instanceof Error && 'code' in error && error.code === code;
}

/** Resolves the cache root used for deterministic large-output artifacts. */
export function resolveModemCacheDirectory(io: CliIo): string {
    const xdgCacheHome = io.env.XDG_CACHE_HOME?.trim();
    if (xdgCacheHome) return path.join(xdgCacheHome, 'modem');
    const home = io.env.HOME?.trim();
    if (home) return path.join(home, '.cache', 'modem');
    return path.join(io.cwd(), '.modem-cache');
}

/** Converts a payload or list of JSONL records into the exact file/stdout representation. */
function serializeCommandPayload(payload: unknown, format: CliOutputFormat, jsonLines?: readonly unknown[]): string {
    if (format === 'jsonl') {
        const records = jsonLines ?? [payload];
        return records.map((record) => JSON.stringify(record)).join('\n') + (records.length === 0 ? '' : '\n');
    }
    return `${JSON.stringify(payload, undefined, format === 'pretty' ? 2 : undefined)}${format === 'pretty' ? '\n' : ''}`;
}

/** Validates an optional deterministic byte budget supplied for tests and constrained environments. */
function parseOutputBudget(rawValue: string | undefined): number {
    if (rawValue === undefined) return DEFAULT_OUTPUT_BUDGET_BYTES;
    const result = positiveIntegerSchema.safeParse(rawValue);
    if (!result.success) {
        throw new CliExit('MODEM_OUTPUT_BUDGET_BYTES must be a positive integer', 3, {
            code: 'CLI_OUTPUT_BUDGET_INVALID',
        });
    }
    return result.data;
}

/** Reuses the standard status/request-id stderr path without writing a second response body. */
function writeResponseMetadata(io: CliIo, response: CliHttpResponse): void {
    writeSuccessfulCliResponse(
        io,
        {
            status: response.status,
            headers: response.headers,
            rawText: '',
            parsedBody: null,
        },
        'json',
    );
}
