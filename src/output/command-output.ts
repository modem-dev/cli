import { createHash } from 'node:crypto';
import path from 'node:path';
import { createArgvPinner, pinProfileInPayload, type ArgvPinner } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import { CliExit, preserveCliFailureRecovery, routeJsonlStreamFailure } from '../core/cli-errors.ts';
import type { CliIo, CliStagedFile } from '../core/cli-io.ts';
import type { CliHttpResponse } from '../http/http-transport.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import {
    createCliResponseMeta,
    createCliSuccessEnvelope,
    resolveCliOutputFormat,
    toCliProtocolValue,
    writeCliFailure,
    writeCliSuccess,
    writeCliText,
    type CliSuccessMeta,
    type CliOutputFormat,
} from './cli-output.ts';
import { projectCliSuccessWithJq } from './jq-output.ts';
import { renderGenericText } from './text-render.ts';

/** Options for rendering one successful command payload. */
export interface CommandPayloadOptions<Payload, JsonLine = Payload> {
    readonly payload: Payload;
    readonly meta?: Readonly<CliSuccessMeta>;
    readonly response?: CliHttpResponse;
    readonly format?: CliOutputFormat;
    /** System jq expression applied to the complete success envelope before it is written. */
    readonly jq?: string;
    readonly outputFile?: string;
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
     * Renders the payload as text; omitted, the generic renderer is used. It receives the payload with its
     * commands already pinned to the active profile, and the pinner for any command it composes itself.
     */
    readonly renderText?: (payload: Payload, pin: ArgvPinner) => string;
}

/** Receipt written to stdout when the caller sent the output to a file. */
export interface CliOutputReceipt {
    readonly path: string;
    readonly format: 'json' | 'jsonl' | 'raw';
    readonly byte_count: number;
    readonly sha256: string;
}

/**
 * Writes one complete failure and returns the failure whose exit code was emitted.
 *
 * When the failure itself cannot be written, a `CLI_OUTPUT_WRITE_FAILED` failure that keeps its recovery facts is
 * written instead: to the same stream, or to stderr when that one cannot be written at all.
 */
export function writeCliFailureWithFallback(io: CliIo, error: CliExit, format?: CliOutputFormat): CliExit {
    try {
        writeCliFailure(io, error, format);
        return error;
    } catch (cause) {
        const stateAwareFailure =
            error.code === 'CLI_OUTPUT_WRITE_FAILED'
                ? error
                : preserveCliFailureRecovery(
                      error,
                      new CliExit('CLI failure output could not be written', 1, { code: 'CLI_OUTPUT_WRITE_FAILED', cause }),
                  );
        const routedFailure = error.failureStream === 'stderr' ? routeJsonlStreamFailure(stateAwareFailure) : stateAwareFailure;
        try {
            writeCliFailure(io, routedFailure, format);
        } catch {
            writeFailureToStderr(io, routedFailure);
        }
        return routedFailure;
    }
}

/** The last way to report a failure: stdout takes nothing, so the envelope goes to stderr whatever the format. */
function writeFailureToStderr(io: CliIo, error: CliExit): void {
    try {
        writeCliFailure(io, routeJsonlStreamFailure(error));
    } catch {
        // Neither stream can be written; the exit code still reports the failure.
    }
}

/** Incremental writer that publishes a large successful raw response only after completion. */
export interface RawCommandOutputReservation {
    readonly path: string;
    write(chunk: Uint8Array): Promise<void>;
    complete(): Promise<void>;
    /** Removes the unfinished file. Safe at any stage and more than once; a completed output is kept. */
    abort(): Promise<void>;
}

/**
 * Refuses a doomed output destination before the caller sends anything.
 *
 * A mutation that lands and then fails to write its own receipt is indistinguishable from one that never
 * ran, so every locally decidable output failure has to be raised while the request is still unsent. The
 * real write keeps its own exclusive creation: this is an early refusal, never the only one.
 */
export async function assertCommandOutputWritable(io: CliIo, outputFile: string | undefined): Promise<void> {
    if (outputFile === undefined) return;

    // A shell expands an unquoted `~`; one that arrives here would name a directory called `~`.
    if (/^~(?:[/\\]|$)/u.test(outputFile)) {
        throw new CliExit(`CLI output path starts with an unexpanded "~"; write the home directory out in full: ${outputFile}`, 3, {
            code: 'CLI_OUTPUT_PATH_INVALID',
            safeDetails: { path: outputFile, reason: 'unexpanded_home' },
        });
    }
    const outputPath = path.resolve(io.cwd(), outputFile);
    const parent = await io.findUnwritableParent(outputPath);
    if (parent !== undefined) {
        const problem = parent.reason === 'not_a_directory' ? 'is not a directory' : 'is not writable';
        throw new CliExit(`CLI output file cannot be created because ${parent.path} ${problem}: ${outputPath}`, 3, {
            code: 'CLI_OUTPUT_PATH_INVALID',
            safeDetails: { path: outputPath, parent: parent.path, reason: parent.reason },
        });
    }
    let state: string;
    try {
        state = (await io.inspectPath(outputPath)).kind;
    } catch {
        // An undecidable destination is not a predictable refusal; leave it to the write itself to report.
        return;
    }
    if (state !== 'missing') throw createOccupiedOutputError(outputPath, state);
}

/** Stages an explicit mode-0600 raw output and hashes chunks without retaining the response in memory. */
export async function reserveRawCommandOutput(io: CliIo, outputFile: string): Promise<RawCommandOutputReservation> {
    await assertCommandOutputWritable(io, outputFile);
    const outputPath = path.resolve(io.cwd(), outputFile);
    const staged = await attemptOutputWrite(outputPath, () => io.stageFile(outputPath));
    const sha256 = createHash('sha256');
    let byteCount = 0;
    return {
        path: outputPath,
        write: async (chunk) => {
            await attemptOutputWrite(outputPath, () => staged.write(chunk));
            sha256.update(chunk);
            byteCount += chunk.byteLength;
        },
        complete: () =>
            attemptOutputWrite(outputPath, async () => {
                await publishCommandOutput(io, staged, outputPath);
                writeRawOutputReceipt(io, outputPath, byteCount, sha256.digest('hex'));
                await io.flushOutput();
            }),
        abort: () => staged.discard(),
    };
}

/** Runs one step of writing an output file, naming the file in the failure when the step itself does not explain it. */
async function attemptOutputWrite<Result>(outputPath: string, step: () => Promise<Result>): Promise<Result> {
    try {
        return await step();
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw new CliExit(`CLI output file could not be written: ${outputPath}`, 1, { code: 'CLI_OUTPUT_WRITE_FAILED', cause });
    }
}

/** Writes the stdout receipt for one exact streamed raw response. */
function writeRawOutputReceipt(io: CliIo, outputPath: string, byteCount: number, sha256: string): void {
    const receipt: CliOutputReceipt = {
        path: outputPath,
        format: 'raw',
        byte_count: byteCount,
        sha256,
    };
    writeCliOutputReceipt(io, receipt);
}

/**
 * Writes one complete payload to stdout, or to the caller's output file with a receipt on stdout. It resolves once
 * stdout took everything, so a caller whose change is already applied learns that its result was not delivered.
 */
export async function writeCommandPayload<Payload, JsonLine = Payload>(
    io: CliIo,
    options: CommandPayloadOptions<Payload, JsonLine>,
): Promise<void> {
    await writeUnflushedPayload(io, options);
    await io.flushOutput();
}

async function writeUnflushedPayload<Payload, JsonLine>(
    io: CliIo,
    unpinnedOptions: CommandPayloadOptions<Payload, JsonLine>,
): Promise<void> {
    // Every command a result names is pinned to the active profile here, once, before the result is rendered
    // as text or JSON, so what is printed can be run as printed.
    const options = { ...unpinnedOptions, payload: pinProfileInPayload(unpinnedOptions.payload, getActiveProfile(io)) };
    const requestedFormat = resolveCliOutputFormat(io, options.format);
    // Text is a rendering of the envelope's data for a person. Projection and files are byte contracts,
    // so they keep the JSON form whatever the terminal is.
    if (requestedFormat === 'text' && options.jq === undefined && options.outputFile === undefined) {
        writeCliText(
            io,
            options.renderText?.(options.payload, createArgvPinner(io)) ?? renderGenericText(toCliProtocolValue(options.payload)),
        );
        writePartialListNotice(io, options);
        return;
    }
    const effectiveFormat = requestedFormat === 'text' ? 'pretty' : requestedFormat;
    const responseMeta = options.response === undefined ? { ...options.meta } : createCliResponseMeta(options.response, options.meta);
    const successEnvelope = effectiveFormat === 'jsonl' ? undefined : createCliSuccessEnvelope(options.payload, responseMeta);
    const outputPayload = successEnvelope ?? options.payload;
    let serialized: string;
    if (options.jq !== undefined) {
        if (successEnvelope === undefined) {
            throw new CliExit('jq requires a standard success envelope', 3, { code: 'CLI_JQ_OUTPUT_UNSUPPORTED' });
        }
        serialized = await projectCliSuccessWithJq(io, successEnvelope, options.jq);
    } else {
        serialized = serializeCommandPayload(outputPayload, effectiveFormat, options.jsonLines);
    }

    if (options.outputFile !== undefined) {
        const outputPath = path.resolve(io.cwd(), options.outputFile);
        const contents = Buffer.from(serialized);
        await attemptOutputWrite(outputPath, async () => {
            const staged = await io.stageFile(outputPath);
            try {
                await staged.write(contents);
                await publishCommandOutput(io, staged, outputPath);
            } finally {
                await staged.discard();
            }
        });

        const receipt: CliOutputReceipt = {
            path: outputPath,
            format: options.jq === undefined && effectiveFormat === 'jsonl' ? 'jsonl' : 'json',
            byte_count: contents.byteLength,
            sha256: createHash('sha256').update(contents).digest('hex'),
        };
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

/** Moves a finished staged file to its destination, refusing when something appeared there meanwhile. */
async function publishCommandOutput(io: CliIo, staged: CliStagedFile, outputPath: string): Promise<void> {
    if (await staged.publish()) return;
    throw createOccupiedOutputError(outputPath, (await io.inspectPath(outputPath)).kind);
}

/** Says on stderr that a list shown as text is only part of the collection, which JSON output carries in `meta`. */
function writePartialListNotice(io: CliIo, options: Pick<CommandPayloadOptions<unknown>, 'pagination' | 'itemCount'>): void {
    const { pagination, itemCount } = options;
    if (pagination === undefined || pagination.complete || itemCount === undefined) return;
    const count = (value: number): string => value.toLocaleString('en-US');
    io.writeStderr(`${count(itemCount)} of ${count(pagination.totalCount)} shown; use --page or --all\n`);
}

/** Creates the refusal for whatever already occupies an output path. */
function createOccupiedOutputError(outputPath: string, kind: string): CliExit {
    return kind === 'symlink' ? createOutputSymlinkError(outputPath) : createOutputExistsError(outputPath);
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

/** Converts a payload or list of JSONL records into the exact file/stdout representation. */
function serializeCommandPayload<Payload, JsonLine>(payload: Payload, format: CliOutputFormat, jsonLines?: readonly JsonLine[]): string {
    if (format === 'jsonl') {
        const records = jsonLines ?? [payload];
        return records.map((record) => JSON.stringify(record)).join('\n') + (records.length === 0 ? '' : '\n');
    }
    return `${JSON.stringify(payload, undefined, format === 'pretty' ? 2 : undefined)}${format === 'pretty' ? '\n' : ''}`;
}
