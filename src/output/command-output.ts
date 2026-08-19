import { createHash, randomUUID } from 'node:crypto';
import { constants, link, lstat, open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import type { CliHttpResponse } from '../http/http-transport.ts';
import { assertNoSymlinkOrJunctionAncestors, type FsAncestorContainmentOptions } from '../safety/fs-containment.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import {
    createCliResponseMeta,
    createCliSuccessEnvelope,
    writeCliSuccess,
    type CliSuccessMeta,
    type CliFailureEnvelope,
    type CliOutputFormat,
} from './cli-output.ts';
import { projectCliSuccessWithJq } from './jq-output.ts';

const DEFAULT_OUTPUT_BUDGET_BYTES = 40_000;
/** Default chunk size for `modem artifact read`, also baked into the continuation argv this module emits. */
export const DEFAULT_ARTIFACT_READ_BYTES = 16_384;
const positiveIntegerSchema = z.coerce.number().int().positive();

/** Options for rendering, externalizing, or streaming one successful command payload. */
export interface CommandPayloadOptions<Payload, JsonLine = Payload> {
    readonly payload: Payload;
    /** Normal-command metadata. Ignored only by explicitly native output such as `modem api`. */
    readonly meta?: Readonly<CliSuccessMeta>;
    /** Bypasses the success envelope for raw API responses. */
    readonly native?: boolean;
    /** Exact non-JSON response bytes; when present, serialization and artifact hashing use this text directly. */
    readonly rawContents?: string;
    readonly response?: CliHttpResponse;
    readonly format?: CliOutputFormat;
    /** System jq expression applied to the complete success envelope before output size handling. */
    readonly jq?: string;
    readonly outputFile?: string;
    /** False for commands whose result must remain inline even when it exceeds the normal output budget. */
    readonly allowAutomaticArtifact?: boolean;
    readonly itemCount?: number;
    readonly pagination?: {
        readonly totalCount: number;
        readonly page: number;
        readonly limit: number;
        readonly pagesFetched: number;
        readonly complete: boolean;
    };
    readonly jsonLines?: readonly JsonLine[];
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
    readonly format: 'json' | 'jsonl' | 'raw';
    readonly item_count?: number;
    readonly total_count?: number;
    readonly page?: number;
    readonly limit?: number;
    readonly pages_fetched?: number;
    readonly complete?: boolean;
    readonly byte_count: number;
    readonly sha256: string;
    readonly automatic: boolean;
    readonly next_steps?: readonly CliNextStep[];
}

/** Writes a full failure envelope to an explicit or automatic artifact and returns its compact receipt. */
export async function externalizeCliFailureEnvelope(
    io: CliIo,
    envelope: CliFailureEnvelope,
    format?: CliOutputFormat,
): Promise<CliOutputReceipt | undefined> {
    const effectiveFormat = format ?? (io.stdoutIsTTY ? 'pretty' : 'json');
    const serialized = JSON.stringify(envelope, undefined, effectiveFormat === 'pretty' ? 2 : undefined);
    const byteCount = Buffer.byteLength(serialized);
    const outputBudget = parseOutputBudget(io.env.MODEM_OUTPUT_BUDGET_BYTES);
    if (byteCount <= outputBudget) return undefined;

    const sha256 = createHash('sha256').update(serialized).digest('hex');
    const outputPath = path.join(resolveModemCacheDirectory(io), 'artifacts', `${sha256}.json`);
    try {
        await io.mkdir(path.dirname(outputPath));
        await writeSecureCommandOutput(io, outputPath, serialized, true);
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw new CliExit(`CLI failure artifact could not be written: ${outputPath}`, 1, {
            code: 'CLI_OUTPUT_WRITE_FAILED',
            cause,
        });
    }
    return { path: outputPath, format: 'json', byte_count: byteCount, sha256, automatic: true };
}

/** Creates the deterministic command that reads one output artifact from byte zero. */
export function createArtifactReadNextStep(receipt: Pick<CliOutputReceipt, 'format' | 'path' | 'sha256'>): CliNextStep {
    return {
        action: 'read_output_artifact',
        argv: [
            'modem',
            'artifact',
            'read',
            receipt.path,
            '--max-bytes',
            String(DEFAULT_ARTIFACT_READ_BYTES),
            '--cursor',
            '0',
            '--sha256',
            receipt.sha256,
            '--artifact-format',
            receipt.format,
            '--format',
            'json',
        ],
    };
}

/** Incremental writer for a large successful raw response reserved before the request starts. */
export interface RawCommandOutputReservation {
    readonly path: string;
    write(chunk: Uint8Array): Promise<void>;
    complete(): Promise<void>;
    abort(): Promise<void>;
}

/** Output failures decided by local state alone, so a command can refuse them before it performs a side effect. */
const OUTPUT_DESTINATION_FAILURE_CODES = new Set([
    'CLI_OUTPUT_BUDGET_INVALID',
    'CLI_OUTPUT_EXISTS',
    'CLI_OUTPUT_SYMLINK_REJECTED',
    'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
    'CLI_OUTPUT_WRITE_FAILED',
]);

/** True when a failure came from the output destination rather than from the request the command sent. */
export function isCliOutputDestinationFailure(cause: unknown): cause is CliExit {
    return cause instanceof CliExit && OUTPUT_DESTINATION_FAILURE_CODES.has(cause.code);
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
    if (isProcessBackedCliIo(io)) {
        await assertNoSymlinkOrJunctionAncestors(outputPath, resolveOutputContainmentOptions(io, outputPath));
    }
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

/** Reserves an explicit mode-0600 raw output and hashes chunks without retaining the response in memory. */
export async function reserveRawCommandOutput(io: CliIo, outputFile: string): Promise<RawCommandOutputReservation> {
    const outputPath = path.resolve(io.cwd(), outputFile);
    await assertCommandOutputWritable(io, outputFile);
    const sha256 = createHash('sha256');
    let byteCount = 0;
    let completed = false;

    if (!isProcessBackedCliIo(io)) {
        await io.mkdir(path.dirname(outputPath));
        await io.writeFile(outputPath, '', { mode: 0o600 });
        const chunks: Uint8Array[] = [];
        return {
            path: outputPath,
            write: async (chunk) => {
                chunks.push(chunk.slice());
                sha256.update(chunk);
                byteCount += chunk.byteLength;
            },
            complete: async () => {
                try {
                    await io.writeFile(outputPath, Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'), {
                        mode: 0o600,
                    });
                    completed = true;
                    writeRawOutputReceipt(io, outputPath, byteCount, sha256.digest('hex'));
                } catch (cause) {
                    if (!completed) await io.removeFile(outputPath).catch(() => undefined);
                    throw new CliExit(`CLI raw output file could not be completed: ${outputPath}`, 1, {
                        code: 'CLI_OUTPUT_WRITE_FAILED',
                        cause,
                    });
                }
            },
            abort: async () => {
                if (!completed) await io.removeFile(outputPath).catch(() => undefined);
            },
        };
    }

    await assertNoSymlinkOrJunctionAncestors(outputPath, resolveOutputContainmentOptions(io, outputPath));
    await io.mkdir(path.dirname(outputPath));
    const fileHandle = await open(outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    return {
        path: outputPath,
        write: async (chunk) => {
            try {
                let persistedByteCount = 0;
                while (persistedByteCount < chunk.byteLength) {
                    const { bytesWritten } = await fileHandle.write(chunk, persistedByteCount, chunk.byteLength - persistedByteCount);
                    if (bytesWritten === 0) {
                        throw new Error('CLI raw output write made no progress');
                    }
                    persistedByteCount += bytesWritten;
                }
                sha256.update(chunk);
                byteCount += chunk.byteLength;
            } catch (cause) {
                throw new CliExit(`CLI raw output file could not be written: ${outputPath}`, 1, {
                    code: 'CLI_OUTPUT_WRITE_FAILED',
                    cause,
                });
            }
        },
        complete: async () => {
            try {
                await fileHandle.sync();
                await fileHandle.close();
                completed = true;
                writeRawOutputReceipt(io, outputPath, byteCount, sha256.digest('hex'));
            } catch (cause) {
                await fileHandle.close().catch(() => undefined);
                if (!completed) await unlink(outputPath).catch(() => undefined);
                throw new CliExit(`CLI raw output file could not be completed: ${outputPath}`, 1, {
                    code: 'CLI_OUTPUT_WRITE_FAILED',
                    cause,
                });
            }
        },
        abort: async () => {
            if (completed) return;
            await fileHandle.close().catch(() => undefined);
            await unlink(outputPath).catch(() => undefined);
        },
    };
}

/** Writes the stdout receipt for one exact streamed raw response. */
function writeRawOutputReceipt(io: CliIo, outputPath: string, byteCount: number, sha256: string): void {
    const receipt: CliOutputReceipt = {
        path: outputPath,
        format: 'raw',
        byte_count: byteCount,
        sha256,
        automatic: false,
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
                    '--artifact-format',
                    'raw',
                    '--format',
                    'json',
                ],
            },
        ],
    };
    writeCliOutputReceipt(io, receipt);
}

/** Writes one payload inline, to an explicit file, or to a deterministic cache artifact when it exceeds budget. */
export async function writeBoundedCommandPayload<Payload, JsonLine = Payload>(
    io: CliIo,
    options: CommandPayloadOptions<Payload, JsonLine>,
): Promise<void> {
    const effectiveFormat = options.format ?? (io.stdoutIsTTY ? 'pretty' : 'json');
    const responseMeta = options.response === undefined ? { ...options.meta } : createCliResponseMeta(options.response, options.meta);
    const envelopeOutput = options.native !== true && effectiveFormat !== 'jsonl';
    const successEnvelope = envelopeOutput ? createCliSuccessEnvelope(options.payload, responseMeta) : undefined;
    const outputPayload = successEnvelope ?? options.payload;
    let serialized: string;
    if (options.jq !== undefined) {
        if (successEnvelope === undefined) {
            throw new CliExit('jq requires a standard success envelope', 3, { code: 'CLI_JQ_OUTPUT_UNSUPPORTED' });
        }
        serialized = await projectCliSuccessWithJq(io, successEnvelope, options.jq);
    } else {
        serialized =
            options.rawContents === undefined
                ? serializeCommandPayload(outputPayload, effectiveFormat, options.jsonLines)
                : options.rawContents;
    }
    const byteCount = Buffer.byteLength(serialized);
    const outputBudget = parseOutputBudget(io.env.MODEM_OUTPUT_BUDGET_BYTES);
    if (options.jq !== undefined && options.allowAutomaticArtifact === false && byteCount > outputBudget) {
        throw new CliExit('jq output exceeds the inline output budget for this command', 1, {
            code: 'CLI_JQ_OUTPUT_BUDGET_EXCEEDED',
            safeDetails: { byte_count: byteCount, output_budget_bytes: outputBudget },
        });
    }
    const shouldCreateArtifact =
        options.allowAutomaticArtifact !== false &&
        options.outputFile === undefined &&
        effectiveFormat !== 'jsonl' &&
        byteCount > outputBudget;

    if (options.outputFile !== undefined || shouldCreateArtifact) {
        const extension =
            options.jq !== undefined
                ? 'json'
                : options.rawContents === undefined
                  ? effectiveFormat === 'jsonl'
                      ? 'jsonl'
                      : 'json'
                  : 'raw';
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

        const receipt = {
            path: outputPath,
            format: extension,
            byte_count: byteCount,
            sha256,
            automatic: shouldCreateArtifact,
        } as const;
        if (options.native === true) {
            writeCliOutputReceipt(io, {
                ...receipt,
                item_count: options.itemCount,
                total_count: options.pagination?.totalCount,
                page: options.pagination?.page,
                limit: options.pagination?.limit,
                pages_fetched: options.pagination?.pagesFetched,
                complete: options.pagination?.complete,
                next_steps: [createArtifactReadNextStep({ path: outputPath, sha256, format: extension }), ...(options.nextSteps ?? [])],
            });
            return;
        }
        const receiptMeta: CliSuccessMeta = { ...responseMeta };
        if (options.itemCount !== undefined) receiptMeta.item_count = options.itemCount;
        writeCliSuccess(io, { artifact: receipt }, receiptMeta, options.format === 'jsonl' ? 'json' : options.format);
        return;
    }

    // Files and receipts stay byte-exact; only direct human-terminal rendering escapes controls.
    const inlineContents = io.stdoutIsTTY ? renderTerminalSafeText(serialized, { preserveLineFeeds: true }) : serialized;
    if (inlineContents) io.writeStdout(options.jq !== undefined || inlineContents.endsWith('\n') ? inlineContents : `${inlineContents}\n`);
}

/** Writes a receipt byte-faithfully for pipes and with terminal controls escaped for interactive stdout. */
function writeCliOutputReceipt(io: CliIo, receipt: CliOutputReceipt): void {
    const serializedReceipt = JSON.stringify(receipt);
    const renderedReceipt = io.stdoutIsTTY ? renderTerminalSafeText(serializedReceipt, { preserveLineFeeds: true }) : serializedReceipt;
    io.writeStdout(`${renderedReceipt}\n`);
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

    await assertNoSymlinkOrJunctionAncestors(outputPath, resolveOutputContainmentOptions(io, outputPath));
    const temporaryPath = `${outputPath}.tmp-${process.pid}-${randomUUID()}`;
    let fileHandle;
    try {
        fileHandle = await open(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await fileHandle.writeFile(contents, { encoding: 'utf8' });
        await fileHandle.sync();
        await fileHandle.close();
        fileHandle = undefined;
        await link(temporaryPath, outputPath);
    } catch (cause) {
        if (isNodeErrorCode(cause, 'EEXIST') || isNodeErrorCode(cause, 'ELOOP')) {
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
        throw cause;
    } finally {
        await fileHandle?.close();
        await unlink(temporaryPath).catch((cause: unknown) => {
            if (!isNodeErrorCode(cause, 'ENOENT')) throw cause;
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
    } catch (cause) {
        if (isNodeErrorCode(cause, 'ENOENT')) return 'missing';
        throw cause;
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
export function isNodeErrorCode(cause: unknown, code: string): cause is NodeJS.ErrnoException {
    return cause instanceof Error && 'code' in cause && cause.code === code;
}

/** Resolves the cache root used for deterministic large-output artifacts. */
export function resolveModemCacheDirectory(io: CliIo): string {
    const xdgCacheHome = io.env.XDG_CACHE_HOME?.trim();
    if (xdgCacheHome) return path.join(xdgCacheHome, 'modem');
    const home = io.env.HOME?.trim();
    if (home) return path.join(home, '.cache', 'modem');
    return path.join(io.cwd(), '.modem-cache');
}

/** Chooses the writable subtree whose descendants must remain ordinary directories. */
function resolveOutputContainmentOptions(io: CliIo, outputPath: string): FsAncestorContainmentOptions {
    const currentDirectory = path.resolve(io.cwd());
    if (isPathInsideOrEqual(outputPath, currentDirectory)) return { boundaryDirectory: currentDirectory };
    const home = io.env.HOME?.trim();
    if (home && isPathInsideOrEqual(outputPath, path.resolve(home))) return { boundaryDirectory: path.resolve(home) };
    const xdgCacheHome = io.env.XDG_CACHE_HOME?.trim();
    if (xdgCacheHome && isPathInsideOrEqual(outputPath, path.resolve(xdgCacheHome))) {
        return { boundaryDirectory: path.resolve(xdgCacheHome) };
    }
    const temporaryDirectory = path.resolve(tmpdir());
    if (isPathInsideOrEqual(outputPath, temporaryDirectory)) return { boundaryDirectory: temporaryDirectory };
    if (process.platform !== 'win32' && isPathInsideOrEqual(outputPath, '/tmp')) {
        // macOS exposes /tmp as a platform-owned link to /private/tmp. Trust that boundary only;
        // every project-controlled descendant is still inspected with lstat.
        return { boundaryDirectory: '/tmp', inspectBoundary: false };
    }
    // Absolute destinations outside known writable roots use the filesystem root as the strict boundary.
    return { boundaryDirectory: path.parse(outputPath).root };
}

/** True when a path is equal to or nested beneath one resolved directory. */
function isPathInsideOrEqual(candidatePath: string, boundaryPath: string): boolean {
    const relative = path.relative(boundaryPath, candidatePath);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** Converts a payload or list of JSONL records into the exact file/stdout representation. */
function serializeCommandPayload<Payload, JsonLine>(payload: Payload, format: CliOutputFormat, jsonLines?: readonly JsonLine[]): string {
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
