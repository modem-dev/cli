import { createHash, randomUUID } from 'node:crypto';
import { constants, link, lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createArgvPinner, pinProfileInPayload, type ArgvPinner } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import {
    CliExit,
    markCliFailureOutputExternalization,
    preserveCliFailureRecovery,
    readMutationOutcome,
    routeJsonlStreamFailure,
} from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import type { CliHttpResponse } from '../http/http-transport.ts';
import { assertNoSymlinkOrJunctionAncestors, type FsAncestorContainmentOptions } from '../safety/fs-containment.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import {
    createCliResponseMeta,
    createOutgoingCliFailureEnvelope,
    createCliSuccessEnvelope,
    resolveCliOutputFormat,
    toCliProtocolValue,
    writeCliFailure,
    writeCliSuccess,
    writeCliText,
    withCliWarnings,
    type CliSuccessMeta,
    type CliFailureEnvelope,
    type CliOutputFormat,
} from './cli-output.ts';
import { projectCliSuccessWithJq } from './jq-output.ts';
import { renderGenericText } from './text-render.ts';

const DEFAULT_OUTPUT_BUDGET_BYTES = 40_000;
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
    /** Renders the payload for a person when the output format is text; omitted, the generic renderer is used. */
    /**
     * Renders the payload as text. It receives the payload with its commands already pinned to the active
     * profile, and the pinner for any command it composes itself.
     */
    readonly renderText?: (payload: Payload, pin: ArgvPinner) => string;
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
}

/** Writes a full failure envelope to an automatic artifact and returns its compact receipt. */
async function externalizeCliFailureEnvelope(
    io: CliIo,
    envelope: CliFailureEnvelope,
    format?: CliOutputFormat,
): Promise<CliOutputReceipt | undefined> {
    const effectiveFormat = resolveCliOutputFormat(io, format);
    const serialized = JSON.stringify(envelope, undefined, effectiveFormat === 'json' ? undefined : 2);
    const byteCount = Buffer.byteLength(serialized);
    const outputBudget = parseOutputBudget(io.env.MODEM_OUTPUT_BUDGET_BYTES);
    if (byteCount <= outputBudget) return undefined;

    const sha256 = createHash('sha256').update(serialized).digest('hex');
    const outputPath = path.join(resolveModemCacheDirectory(io), 'artifacts', `${sha256}.json`);
    try {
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

/** Attempts one bounded failure artifact while leaving final stream emission to the caller. */
export async function prepareBoundedCliFailure(io: CliIo, error: CliExit, format?: CliOutputFormat): Promise<CliExit> {
    if (error.outputAlreadyWritten || error.outputExternalizationOutcome !== undefined) return error;
    // A text failure is a few stderr lines for a person; only the JSON envelope can outgrow the output budget.
    if (error.failureStream !== 'stderr' && resolveCliOutputFormat(io, format) === 'text') return error;
    try {
        const artifact = await externalizeCliFailureEnvelope(io, createOutgoingCliFailureEnvelope(io, error), format);
        return artifact === undefined ? error : createExternalizedCliFailure(error, artifact);
    } catch (cause) {
        const outputFailure =
            cause instanceof CliExit
                ? cause
                : new CliExit('CLI failure output could not be written', 1, { code: 'CLI_OUTPUT_WRITE_FAILED', cause });
        const stateAwareFailure = preserveCliFailureRecovery(error, outputFailure);
        const routedFailure = error.failureStream === 'stderr' ? routeJsonlStreamFailure(stateAwareFailure) : stateAwareFailure;
        return markCliFailureOutputExternalization(routedFailure, 'failed');
    }
}

/** Writes one bounded failure and returns the failure whose exit code was emitted. */
export async function writeBoundedCliFailure(io: CliIo, error: CliExit, format?: CliOutputFormat): Promise<CliExit> {
    const preparedFailure = await prepareBoundedCliFailure(io, error, format);
    try {
        writeCliFailure(io, preparedFailure, format);
        return preparedFailure;
    } catch (cause) {
        const outputFailure = new CliExit('CLI failure output could not be written', 1, {
            code: 'CLI_OUTPUT_WRITE_FAILED',
            cause,
        });
        const stateAwareFailure = preserveCliFailureRecovery(preparedFailure, outputFailure);
        const routedFailure = error.failureStream === 'stderr' ? routeJsonlStreamFailure(stateAwareFailure) : stateAwareFailure;
        writeCliFailure(io, routedFailure, format);
        return routedFailure;
    }
}

/** Retains failure classification and any write outcome while replacing oversized details with their artifact receipt. */
function createExternalizedCliFailure(error: CliExit, artifact: CliOutputReceipt): CliExit {
    return new CliExit(error.message, error.exitCode, {
        code: error.code,
        status: error.status,
        retryAfter: error.retryAfter,
        requestId: error.requestId,
        retryable: error.retryable,
        idempotencyKey: error.idempotencyKey,
        safeDetails: { ...readMutationOutcome(error), artifact },
        nextStep: error.nextStep,
        outputExternalizationOutcome: 'externalized',
        failureStream: error.failureStream,
        cause: error,
    });
}

/** Incremental writer that publishes a large successful raw response only after completion. */
export interface RawCommandOutputReservation {
    readonly path: string;
    write(chunk: Uint8Array): Promise<void>;
    complete(): Promise<void>;
    abort(): Promise<void>;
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

/** Stages an explicit mode-0600 raw output and hashes chunks without retaining the response in memory. */
export async function reserveRawCommandOutput(io: CliIo, outputFile: string): Promise<RawCommandOutputReservation> {
    const outputPath = path.resolve(io.cwd(), outputFile);
    await assertCommandOutputWritable(io, outputFile);
    const sha256 = createHash('sha256');
    let byteCount = 0;
    let completed = false;

    if (!isProcessBackedCliIo(io)) {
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
                    await writeSecureCommandOutput(
                        io,
                        outputPath,
                        Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'),
                        false,
                    );
                    completed = true;
                    writeRawOutputReceipt(io, outputPath, byteCount, sha256.digest('hex'));
                } catch (cause) {
                    if (cause instanceof CliExit) throw cause;
                    throw new CliExit(`CLI raw output file could not be completed: ${outputPath}`, 1, {
                        code: 'CLI_OUTPUT_WRITE_FAILED',
                        cause,
                    });
                }
            },
            abort: async () => undefined,
        };
    }

    await assertNoSymlinkOrJunctionAncestors(outputPath, resolveOutputContainmentOptions(io, outputPath));
    await io.mkdir(path.dirname(outputPath));
    const temporaryPath = `${outputPath}.tmp-${process.pid}-${randomUUID()}`;
    const fileHandle = await openPrivateOutputFile(temporaryPath);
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
                await publishStagedOutputFile(fileHandle, temporaryPath, outputPath);
                await fileHandle.close();
                completed = true;
                writeRawOutputReceipt(io, outputPath, byteCount, sha256.digest('hex'));
            } catch (cause) {
                await fileHandle.close().catch(() => undefined);
                if (isNodeErrorCode(cause, 'EEXIST') || isNodeErrorCode(cause, 'ELOOP')) {
                    const state = await inspectRealOutputPath(outputPath);
                    if (state === 'symlink') throw createOutputSymlinkError(outputPath);
                    throw createOutputExistsError(outputPath);
                }
                throw new CliExit(`CLI raw output file could not be completed: ${outputPath}`, 1, {
                    code: 'CLI_OUTPUT_WRITE_FAILED',
                    cause,
                });
            } finally {
                await unlink(temporaryPath).catch(() => undefined);
            }
        },
        abort: async () => {
            if (completed) return;
            await fileHandle.close().catch(() => undefined);
            await unlink(temporaryPath).catch(() => undefined);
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
    };
    writeCliOutputReceipt(io, receipt);
}

/** Writes one payload inline, to an explicit file, or to a deterministic cache artifact when it exceeds budget. */
export async function writeBoundedCommandPayload<Payload, JsonLine = Payload>(
    io: CliIo,
    unpinnedOptions: CommandPayloadOptions<Payload, JsonLine>,
): Promise<void> {
    // Every command a result names is pinned to the active profile here, once, before the result is rendered
    // as text or JSON, so what is printed can be run as printed.
    // Native output is another program's bytes, passed through untouched.
    const options =
        unpinnedOptions.native === true || unpinnedOptions.rawContents !== undefined
            ? unpinnedOptions
            : { ...unpinnedOptions, payload: pinProfileInPayload(unpinnedOptions.payload, getActiveProfile(io)) };
    const requestedFormat = resolveCliOutputFormat(io, options.format);
    // Text is a rendering of the envelope's data for a person. Projection, files, native output and artifacts
    // are byte contracts, so they keep the JSON form whatever the terminal is.
    const rendersText =
        requestedFormat === 'text' &&
        options.jq === undefined &&
        options.outputFile === undefined &&
        options.native !== true &&
        options.rawContents === undefined;
    if (rendersText) {
        writeCliText(
            io,
            options.renderText?.(options.payload, createArgvPinner(io)) ?? renderGenericText(toCliProtocolValue(options.payload)),
        );
        return;
    }
    const effectiveFormat = requestedFormat === 'text' ? 'pretty' : requestedFormat;
    const responseMeta = withCliWarnings(
        io,
        options.response === undefined ? { ...options.meta } : createCliResponseMeta(options.response, options.meta),
    );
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
            });
            return;
        }
        const receiptMeta: CliSuccessMeta = { ...responseMeta, externalized: true };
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
        await io.mkdir(path.dirname(outputPath), allowIdenticalExistingArtifact ? { mode: 0o700 } : undefined);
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
    if (allowIdenticalExistingArtifact) {
        await io.mkdir(resolveModemCacheDirectory(io), { mode: 0o700 });
        await io.mkdir(path.dirname(outputPath), { mode: 0o700 });
    } else {
        await io.mkdir(path.dirname(outputPath));
    }
    const temporaryPath = `${outputPath}.tmp-${process.pid}-${randomUUID()}`;
    let fileHandle: FileHandle | undefined;
    try {
        fileHandle = await openPrivateOutputFile(temporaryPath);
        await fileHandle.writeFile(contents, { encoding: 'utf8' });
        await fileHandle.sync();
        await publishStagedOutputFile(fileHandle, temporaryPath, outputPath);
        await fileHandle.close();
        fileHandle = undefined;
    } catch (cause) {
        if (isNodeErrorCode(cause, 'EEXIST') || isNodeErrorCode(cause, 'ELOOP')) {
            const state = await inspectRealOutputPath(outputPath);
            if (state === 'symlink') throw createOutputSymlinkError(outputPath);
            if (allowIdenticalExistingArtifact && state === 'file') {
                const existingHandle = await open(outputPath, constants.O_RDONLY | constants.O_NOFOLLOW);
                try {
                    const existing = await existingHandle.readFile({ encoding: 'utf8' });
                    if (existing === contents) {
                        await existingHandle.chmod(0o600);
                        return;
                    }
                } finally {
                    await existingHandle.close();
                }
            }
            throw createOutputExistsError(outputPath);
        }
        throw cause;
    } finally {
        try {
            await fileHandle?.close().catch(() => undefined);
        } finally {
            await unlink(temporaryPath).catch((cause: unknown) => {
                if (!isNodeErrorCode(cause, 'ENOENT')) throw cause;
            });
        }
    }
}

/** Opens one private output file and removes it if descriptor-based mode enforcement fails. */
async function openPrivateOutputFile(outputPath: string): Promise<FileHandle> {
    const fileHandle = await open(outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
        await fileHandle.chmod(0o600);
        return fileHandle;
    } catch (cause) {
        await fileHandle.close().catch(() => undefined);
        await unlink(outputPath).catch(() => undefined);
        throw cause;
    }
}

/** Publishes only the private regular file represented by the still-open staging descriptor. */
async function publishStagedOutputFile(fileHandle: FileHandle, temporaryPath: string, outputPath: string): Promise<void> {
    const descriptorStats = await fileHandle.stat({ bigint: true });
    const temporaryStats = await lstat(temporaryPath, { bigint: true });
    if (!temporaryStats.isFile() || !isSameFileIdentity(descriptorStats, temporaryStats)) {
        throw new Error(`CLI staged output identity changed before publication: ${temporaryPath}`);
    }

    // Node has no portable rename-no-replace. Hard linking is the atomic no-overwrite publication step;
    // filesystems without hard-link support fail rather than exposing a partial destination.
    await link(temporaryPath, outputPath);
    const outputStats = await lstat(outputPath, { bigint: true });
    const privateMode = process.platform === 'win32' || (outputStats.mode & 0o777n) === 0o600n;
    if (!outputStats.isFile() || !privateMode || !isSameFileIdentity(descriptorStats, outputStats)) {
        throw new Error(`CLI published output identity mismatch: ${outputPath}`);
    }
}

/** Compares the stable filesystem identity shared by one descriptor and its hard links. */
function isSameFileIdentity(
    left: { readonly dev: bigint; readonly ino: bigint },
    right: { readonly dev: bigint; readonly ino: bigint },
): boolean {
    return left.dev === right.dev && left.ino === right.ino;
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
function isNodeErrorCode(cause: unknown, code: string): cause is NodeJS.ErrnoException {
    return cause instanceof Error && 'code' in cause && cause.code === code;
}

/** Resolves the cache root used for deterministic large-output artifacts. */
export function resolveModemCacheDirectory(io: CliIo): string {
    const xdgCacheHome = io.env.XDG_CACHE_HOME?.trim();
    if (xdgCacheHome && path.isAbsolute(xdgCacheHome)) return path.join(path.resolve(xdgCacheHome), 'modem');
    const home = io.env.HOME?.trim();
    if (home && path.isAbsolute(home)) return path.join(path.resolve(home), '.cache', 'modem');
    const userSuffix = process.getuid === undefined ? '' : `-${process.getuid()}`;
    const temporaryDirectory = tmpdir();
    let absoluteTemporaryDirectory: string | undefined;
    if (path.isAbsolute(temporaryDirectory)) absoluteTemporaryDirectory = path.resolve(temporaryDirectory);
    else if (io.platform !== 'win32') absoluteTemporaryDirectory = '/tmp';
    if (absoluteTemporaryDirectory === undefined) {
        throw new CliExit('Automatic artifact cache requires an absolute temporary directory', 3, {
            code: 'CLI_OUTPUT_CACHE_INVALID',
        });
    }
    return path.join(absoluteTemporaryDirectory, `modem${userSuffix}`);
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
    if (isPathInsideOrEqual(outputPath, temporaryDirectory)) {
        if (process.platform !== 'win32' && temporaryDirectory === '/tmp') {
            return { boundaryDirectory: '/tmp', inspectBoundary: false };
        }
        return { boundaryDirectory: temporaryDirectory };
    }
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
