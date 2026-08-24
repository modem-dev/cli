import { spawn } from 'node:child_process';
import { chmod, constants, lstat, mkdir, open, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { InvalidArgumentError, type Command, type OutputConfiguration } from 'commander';
import { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliCommandResult, CliIo, CliRunCommandOptions } from '../core/cli-io.ts';
import type { CliHttpResponse } from '../http/http-contracts.ts';
import { readBoundedUtf8Chunks, readUtf8FileWithLimit } from '../safety/bounded-text-input.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';

const cliOutputFormatSchema = z.enum(['json', 'pretty', 'jsonl']);
const cliProtocolValueSchema: z.ZodType<CliProtocolValue> = z.lazy(() =>
    z.union([
        z.string(),
        z.number(),
        z.boolean(),
        z.null(),
        z.array(cliProtocolValueSchema),
        z.record(z.string(), z.union([cliProtocolValueSchema, z.undefined()])),
    ]),
);
const cliProtocolObjectSchema = z.record(z.string(), z.union([cliProtocolValueSchema, z.undefined()]));

/** Terminal control characters handled while reading a masked secret in raw mode. */
const CANCEL = '\u0003';
const END_OF_TRANSMISSION = '\u0004';
const DELETE = '\u007F';

/** Stable output format names accepted by commands that emit JSON. */
export type CliOutputFormat = z.infer<typeof cliOutputFormatSchema>;

/** Recursive JSON values permitted in CLI protocol metadata and failure details. */
export type CliProtocolValue = string | number | boolean | null | CliProtocolObject | readonly CliProtocolValue[];

/** Extensible JSON object shared by protocol-owned metadata and error details. */
export interface CliProtocolObject {
    [field: string]: CliProtocolValue | undefined;
}

/** Recursive JSON values permitted in success-envelope metadata. */
export type CliSuccessMetaValue = CliProtocolValue;

/** Extensible but JSON-bounded metadata owned by the Modem success protocol. */
export interface CliSuccessMeta {
    [field: string]: CliSuccessMetaValue | undefined;
}

/** Versioned success document emitted by every normal Modem command. */
export interface CliSuccessEnvelope<Data = unknown> {
    readonly protocol_version: '1';
    readonly ok: true;
    readonly data: Data;
    readonly meta: Readonly<CliSuccessMeta>;
}

/** Versioned failure document emitted by every normal Modem command. */
export interface CliFailureEnvelope {
    readonly protocol_version: '1';
    readonly ok: false;
    readonly data: null;
    readonly error: {
        readonly code: string;
        readonly message: string;
        readonly retryable: boolean;
        readonly details: Readonly<CliProtocolObject>;
    };
    readonly meta: Readonly<CliSuccessMeta>;
    readonly next_steps?: readonly [CliNextStep];
}

/** Builds the complete success document before projection, hashing, or output-file handling. */
export function createCliSuccessEnvelope<Data>(data: Data, meta: Readonly<CliSuccessMeta> = {}): CliSuccessEnvelope<Data | null> {
    return { protocol_version: '1', ok: true, data: data === undefined ? null : data, meta };
}

/** Builds the complete failure document before stream-specific output routing. */
export function createCliFailureEnvelope(error: CliExit): CliFailureEnvelope {
    const safeDetailsResult = cliProtocolObjectSchema.safeParse(error.safeDetails);
    const safeValueResult = cliProtocolValueSchema.safeParse(error.safeDetails);
    const details: CliProtocolObject = safeDetailsResult.success
        ? { ...safeDetailsResult.data }
        : safeValueResult.success && error.safeDetails !== undefined
          ? { body: safeValueResult.data }
          : {};
    if (error.fieldIssues.length > 0) {
        details.field_issues = error.fieldIssues.map(({ path, message, code }) => ({ path, message, code }));
    }
    if (error.idempotencyKey !== undefined) details.idempotency_key = error.idempotencyKey;

    const meta: CliSuccessMeta = {};
    if (error.status !== undefined) meta.status = error.status;
    if (error.requestId !== undefined) meta.request_id = error.requestId;
    if (error.retryAfter !== undefined) meta.retry_after = error.retryAfter;

    const envelope: CliFailureEnvelope = {
        protocol_version: '1',
        ok: false,
        data: null,
        error: {
            code: error.code,
            message: error.message,
            retryable: error.retryable ?? false,
            details,
        },
        meta,
    };
    return error.nextStep === undefined ? envelope : { ...envelope, next_steps: [error.nextStep] };
}

/** Collects transport facts for a normal command's envelope metadata. */
export function createCliResponseMeta(
    response: Pick<CliHttpResponse, 'status' | 'headers'>,
    meta: Readonly<CliSuccessMeta> = {},
): Readonly<CliSuccessMeta> {
    const requestId = response.headers.get('request-id') ?? response.headers.get('x-request-id') ?? undefined;
    const retryAfter = response.headers.get('retry-after') ?? undefined;
    const responseMeta: CliSuccessMeta = { ...meta, status: response.status };
    if (requestId !== undefined) responseMeta.request_id = requestId;
    if (retryAfter !== undefined) responseMeta.retry_after = retryAfter;
    return responseMeta;
}

/** Creates the sole process-backed IO implementation and handles asynchronous stdout pipe closure. */
export function createProcessCliIo(onBrokenPipe: () => void): CliIo {
    let stdinPromise: Promise<string> | undefined;
    for (const stream of [process.stdout, process.stderr]) {
        stream.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code === 'EPIPE') {
                onBrokenPipe();
                return;
            }
            throw error;
        });
    }
    const processIo: CliIo = {
        env: process.env,
        stdoutIsTTY: Boolean(process.stdout.isTTY),
        stderrIsTTY: Boolean(process.stderr.isTTY),
        stdinIsTTY: Boolean(process.stdin.isTTY),
        platform: process.platform,
        cwd: () => process.cwd(),
        inspectPath: async (path) => {
            try {
                const stats = await lstat(path);
                if (stats.isSymbolicLink()) return { kind: 'symlink', target: await readlink(path) };
                return { kind: stats.isDirectory() ? 'directory' : 'other' };
            } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { kind: 'missing' };
                throw error;
            }
        },
        mkdir: async (path, options) => {
            if (options?.mode !== undefined) await rejectDirectoryLinkLeaf(path);
            await mkdir(path, { recursive: true, mode: options?.mode });
            if (options?.mode !== undefined) await chmodDirectoryDescriptor(path, options.mode);
        },
        promptSecret: (prompt) => readSecretFromTerminal(prompt),
        readFile: (path, options) => readUtf8FileWithLimit(path, options),
        readStdin: (options) => {
            stdinPromise ??=
                options?.maxBytes === undefined ? readUnboundedProcessStdin() : readBoundedUtf8Chunks(process.stdin, options.maxBytes);
            return stdinPromise;
        },
        removeFile: async (path) => {
            await rm(path, { force: true });
        },
        removeDirectoryLink: (path) => removeDirectoryLink(path),
        renameFile: (temporaryPath, path) => rename(temporaryPath, path),
        runCommand: (command, args, options) => runChildProcess(command, args, processIo.env, options),
        symlinkDirectory: async (target, path) => {
            await symlink(target, path, directoryLinkType(process.platform));
        },
        writeFile: async (path, contents, options) => {
            await writeFile(path, contents, { encoding: 'utf8', mode: options?.mode });
            if (options?.mode !== undefined) await chmod(path, options.mode);
        },
        writeStdout: (text) => process.stdout.write(text),
        writeStdoutBytes: (bytes) => process.stdout.write(bytes),
        writeStderr: (text) => process.stderr.write(text),
    };
    return processIo;
}

/** Preserves the legacy unbounded stdin behavior for callers that do not opt into a byte limit. */
function readUnboundedProcessStdin(): Promise<string> {
    return new Promise((resolve, reject) => {
        let contents = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk: string) => {
            contents += chunk;
        });
        process.stdin.on('end', () => resolve(contents));
        process.stdin.on('error', reject);
    });
}

/**
 * Picks the `fs.symlink` type used to link a directory. Windows only lets an elevated process (or one
 * running with Developer Mode on) create a directory symlink, and refuses with EPERM otherwise, so an
 * ordinary user installing a skill gets a junction — which points at the same directory, is created
 * with no special privilege, and is reported as a symlink by `lstat`.
 */
export function directoryLinkType(platform: NodeJS.Platform): 'dir' | 'junction' {
    return platform === 'win32' ? 'junction' : 'dir';
}

/**
 * Deletes a directory link itself, never its target. `unlink` covers POSIX symlinks; Windows rejects
 * it for junctions and directory symlinks (EPERM/EISDIR), which `rmdir` removes without recursing
 * into the linked directory.
 */
async function removeDirectoryLink(path: string): Promise<void> {
    try {
        await unlink(path);
    } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code === 'ENOENT') return;
        if (code !== 'EPERM' && code !== 'EISDIR' && code !== 'ERR_FS_EISDIR') throw error;
        await rmdir(path);
    }
}

/** Runs one child without a shell, bounding hangs and captured output. */
function runChildProcess(
    command: string,
    args: readonly string[],
    environment: CliIo['env'],
    options?: CliRunCommandOptions,
): Promise<CliCommandResult> {
    return new Promise((resolve) => {
        const child = spawn(command, [...args], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...(options?.env ?? environment) },
        });
        let stdout = '';
        let stderr = '';
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const settle = (result: CliCommandResult) => {
            if (settled) return;
            settled = true;
            if (timeout !== undefined) clearTimeout(timeout);
            resolve(result);
        };
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
            stdoutBytes += Buffer.byteLength(chunk);
            if (options?.maximumOutputBytes !== undefined && stdoutBytes > options.maximumOutputBytes) {
                child.kill('SIGKILL');
                settle({ code: null, stdout: '', stderr: '', termination: 'output_limit' });
                return;
            }
            stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
            stderrBytes += Buffer.byteLength(chunk);
            if (options?.maximumOutputBytes !== undefined && stderrBytes > options.maximumOutputBytes) {
                child.kill('SIGKILL');
                settle({ code: null, stdout: '', stderr: '', termination: 'output_limit' });
                return;
            }
            stderr += chunk;
        });
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') {
                child.kill('SIGKILL');
                settle({ code: null, stdout: '', stderr: '', termination: 'spawn_error', errorCode: error.code });
            }
        });
        child.stdin.end(options?.stdin);
        timeout =
            options?.timeoutMs === undefined
                ? undefined
                : setTimeout(() => {
                      child.kill('SIGKILL');
                      settle({ code: null, stdout: '', stderr: '', termination: 'timeout' });
                  }, options.timeoutMs);
        child.on('error', (error: NodeJS.ErrnoException) =>
            settle({ code: null, stdout, stderr, termination: 'spawn_error', errorCode: error.code }),
        );
        child.on('close', (code) => settle({ code, stdout, stderr }));
    });
}

/** Reads one line from an interactive terminal without echoing it; raw mode is restored on every exit path, including Ctrl-C. */
function readSecretFromTerminal(prompt: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const input = process.stdin;
        if (!input.isTTY) {
            reject(
                new CliExit('A secret can only be entered from an interactive terminal', 3, {
                    code: 'CLI_PROMPT_NOT_INTERACTIVE',
                }),
            );
            return;
        }

        process.stderr.write(prompt);
        const wasRaw = input.isRaw;
        input.setRawMode(true);
        input.resume();
        input.setEncoding('utf8');

        let value = '';
        const finish = (settle: () => void) => {
            input.off('data', onData);
            input.setRawMode(wasRaw);
            input.pause();
            process.stderr.write('\n');
            settle();
        };
        const onData = (chunk: string) => {
            for (const character of chunk) {
                switch (character) {
                    case '\r':
                    case '\n':
                    case END_OF_TRANSMISSION:
                        finish(() => resolve(value));
                        return;
                    case CANCEL:
                        finish(() =>
                            reject(new CliExit('Cancelled before any credential was stored', 3, { code: 'CLI_PROMPT_CANCELLED' })),
                        );
                        return;
                    case DELETE:
                    case '\b':
                        value = value.slice(0, -1);
                        break;
                    default:
                        // Ignore the remaining C0 control characters; they are never part of a pasted key.
                        if (character >= ' ') value += character;
                }
            }
        };
        input.on('data', onData);
    });
}

/** Writes command help and parser diagnostics through the shared output boundary. */
export function createCommanderOutput(io: CliIo): OutputConfiguration {
    return {
        writeOut: (text) => io.writeStdout(text),
        writeErr: (text) => io.writeStderr(text),
        outputError: (text, write) => {
            write(io.stderrIsTTY ? renderTerminalSafeText(text, { preserveLineFeeds: true }) : text);
        },
        getOutHelpWidth: () => 80,
        getErrHelpWidth: () => 80,
    };
}

/** Rejects a symlink or junction directory leaf before recursive mkdir can follow it. */
async function rejectDirectoryLinkLeaf(directoryPath: string): Promise<void> {
    try {
        const stats = await lstat(directoryPath);
        if (stats.isSymbolicLink()) throw new Error(`CLI directory path is a symlink or junction: ${directoryPath}`);
    } catch (cause) {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return;
        throw cause;
    }
}

/** Applies a directory mode through an O_NOFOLLOW descriptor, never through a followed pathname. */
async function chmodDirectoryDescriptor(directoryPath: string, mode: number): Promise<void> {
    await rejectDirectoryLinkLeaf(directoryPath);
    // Windows ACLs do not implement POSIX directory modes, and Node cannot open directory handles for
    // fchmod there. The leaf rejection still prevents a junction from being followed.
    if (process.platform === 'win32') return;
    const directoryHandle = await open(directoryPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        if (!(await directoryHandle.stat()).isDirectory()) {
            throw new Error(`CLI directory path is not a directory: ${directoryPath}`);
        }
        await directoryHandle.chmod(mode);
    } finally {
        await directoryHandle.close();
    }
}

/** Writes a successful native response body to stdout without informational stderr. */
export function writeSuccessfulCliResponse(io: CliIo, response: CliHttpResponse, format: CliOutputFormat | undefined): void {
    const pretty = format === 'pretty' || (format === undefined && io.stdoutIsTTY);
    let body = response.rawText;
    if (pretty && response.parsedBody !== undefined && response.parsedBody !== null) {
        body = JSON.stringify(response.parsedBody, null, 2);
    } else if ((format === 'json' || format === 'jsonl') && response.parsedBody !== undefined && response.parsedBody !== null) {
        body = JSON.stringify(response.parsedBody);
    }
    if (body) {
        const renderedBody = io.stdoutIsTTY ? renderTerminalSafeText(body, { preserveLineFeeds: true }) : body;
        io.writeStdout(`${renderedBody.replace(/(?:\r?\n)+$/u, '')}\n`);
    }
}

/** Writes native response bytes to a pipe, while making terminal control sequences inert for a TTY. */
export function writeRawCliResponseBody(io: CliIo, response: CliHttpResponse): void {
    if (io.stdoutIsTTY) {
        io.writeStdout(renderTerminalSafeText(response.rawText, { preserveLineFeeds: true }));
        return;
    }
    if (response.rawBytes !== undefined) io.writeStdoutBytes(response.rawBytes);
    else if (response.rawText.length > 0) io.writeStdout(response.rawText);
}

/** Resolves the `--json` alias into `--format json` as a `preAction` hook, refusing a conflicting `--format`. */
export function applyJsonFormatAlias(actionCommand: Command): void {
    if (actionCommand.getOptionValue('json') !== true) return;
    const format = actionCommand.getOptionValue('format');
    if (format !== undefined && format !== 'json') {
        throw new CliExit('--json cannot be combined with a different --format value', 3, {
            code: 'CLI_OUTPUT_FORMAT_CONFLICT',
        });
    }
    actionCommand.setOptionValue('format', 'json');
}

/** Writes one structured payload as a single JSON line, indented only when `pretty` was requested. */
export function writeJsonPayload<Payload>(io: CliIo, payload: Payload, format: CliOutputFormat | undefined): void {
    const serialized = JSON.stringify(payload, undefined, format === 'pretty' ? 2 : undefined);
    io.writeStdout(`${io.stdoutIsTTY ? renderTerminalSafeText(serialized, { preserveLineFeeds: true }) : serialized}\n`);
}

/** Writes one standard success envelope, using compact JSON for pipes and pretty JSON for terminals. */
export function writeCliSuccess<Data>(io: CliIo, data: Data, meta: Readonly<CliSuccessMeta> = {}, format?: CliOutputFormat): void {
    const effectiveFormat = format ?? (io.stdoutIsTTY ? 'pretty' : 'json');
    writeJsonPayload(io, createCliSuccessEnvelope(data, meta), effectiveFormat);
}

/** Writes a discovery payload, indenting for a human at a TTY unless compact output was requested. */
export function writeDiscoveryPayload<Payload>(io: CliIo, payload: Payload, compact = false): void {
    const serialized = JSON.stringify(payload, undefined, compact ? undefined : io.stdoutIsTTY ? 2 : undefined);
    io.writeStdout(`${io.stdoutIsTTY ? renderTerminalSafeText(serialized, { preserveLineFeeds: true }) : serialized}\n`);
}

/** Validates the stable output format names accepted on the command line. */
export function parseCliOutputFormat(value: string): CliOutputFormat {
    const result = cliOutputFormatSchema.safeParse(value);
    if (!result.success) throw new InvalidArgumentError('format must be json, pretty, or jsonl');
    return result.data;
}

/** Detects a requested output format before Commander parsing so parser failures can still be JSON. */
export function detectCliOutputFormatArgv(argv: readonly string[]): CliOutputFormat | undefined {
    if (argv.includes('--json')) return 'json';
    for (const [index, argument] of argv.entries()) {
        if (argument === '--format') {
            return cliOutputFormatSchema.safeParse(argv[index + 1]).data;
        }
        if (argument.startsWith('--format=')) {
            return cliOutputFormatSchema.safeParse(argument.slice('--format='.length)).data;
        }
    }
    return undefined;
}

/** Writes a standard failure envelope to stdout, except JSONL failures which preserve record-only stdout. */
export function writeCliFailure(io: CliIo, error: CliExit, format?: CliOutputFormat): void {
    if (error.outputAlreadyWritten) return;

    const payload = createCliFailureEnvelope(error);
    if (error.failureStream === 'stderr') {
        const serialized = JSON.stringify(payload);
        io.writeStderr(`${io.stderrIsTTY ? renderTerminalSafeText(serialized, { preserveLineFeeds: true }) : serialized}\n`);
        return;
    }
    const effectiveFormat = format ?? (io.stdoutIsTTY ? 'pretty' : 'json');
    const serialized = JSON.stringify(payload, undefined, effectiveFormat === 'pretty' ? 2 : undefined);
    io.writeStdout(`${io.stdoutIsTTY ? renderTerminalSafeText(serialized, { preserveLineFeeds: true }) : serialized}\n`);
}
