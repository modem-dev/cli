import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
    chmod,
    constants,
    lstat,
    mkdir,
    open,
    readdir,
    readlink,
    realpath,
    rename,
    rm,
    rmdir,
    symlink,
    unlink,
    writeFile,
} from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { createInterface, type Interface } from 'node:readline';
import { InvalidArgumentError, type Command, type OutputConfiguration } from 'commander';
import { z } from 'zod';
import { pinProfileInPayload, pinProfileInProse } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliCommandResult, CliInterruptSignal, CliIo, CliRunCommandOptions } from '../core/cli-io.ts';
import type { CliHttpResponse } from '../http/http-contracts.ts';
import { readBoundedBytes, readBoundedUtf8Chunks, readFileBytesWithLimit, readUtf8FileWithLimit } from '../safety/bounded-text-input.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { createProcessOutput } from './process-output.ts';
import { createProcessTerminal, type ProcessTerminal } from './process-terminal.ts';
import { findUnwritableParent, stageFile } from './staged-file.ts';
import { renderArgv, renderFailureText, renderGenericText } from './text-render.ts';

const cliOutputFormatSchema = z.enum(['json', 'pretty', 'jsonl', 'text']);
/** Any JSON value; the boundary schema for payloads that are rendered or carried without a narrower contract. */
export const cliProtocolValueSchema: z.ZodType<CliProtocolValue> = z.lazy(() =>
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

/**
 * The failure document as it leaves the CLI: every command it names (`next_steps[].argv`, any `*_argv` in
 * `details`, a backticked command in the message) is pinned to the active profile. Both the JSON envelope and
 * the text a terminal shows are rendered from this.
 */
function createOutgoingCliFailureEnvelope(io: CliIo, error: CliExit): CliFailureEnvelope {
    const profile = getActiveProfile(io);
    const envelope = pinProfileInPayload(createCliFailureEnvelope(error), profile);
    return { ...envelope, error: { ...envelope.error, message: pinProfileInProse(envelope.error.message, profile) } };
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
            message: error.idempotencyKey === undefined ? error.message : addRepeatInstruction(error.message, error.idempotencyKey),
            retryable: error.retryable ?? false,
            details,
        },
        meta,
    };
    return error.nextStep === undefined ? envelope : { ...envelope, next_steps: [error.nextStep] };
}

/**
 * Adds how to repeat a failed write safely to its message. The command itself is never quoted: its arguments
 * may hold secrets the CLI cannot recognise, and the caller already has it.
 */
function addRepeatInstruction(message: string, idempotencyKey: string): string {
    const keyOption = renderArgv(['--idempotency-key', idempotencyKey]);
    return `${message.replace(/\.$/u, '')}; run the same command again with ${keyOption} so the change is not applied twice`;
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

/** The line reader `promptLine` opened on stdin, kept so the entrypoint can release stdin when the command ends. */
let promptLines: Interface | undefined;
/** The terminal a prompt may have left reading single keys, kept so the entrypoint can give it back. */
let processTerminal: ProcessTerminal | undefined;
/** How long a lone Esc byte waits for the rest of a sequence before it counts as the Esc key. */
const ESCAPE_HOLD_MILLISECONDS = 30;

/**
 * Releases stdin once the command has ended, so a read nobody waits for any more does not keep the process alive,
 * and returns a terminal to whole lines and a visible cursor however the command ended.
 */
export function closeProcessCliPrompts(): void {
    processTerminal?.restore();
    promptLines?.close();
    promptLines = undefined;
    process.stdin.destroy();
}

/** Creates the sole process-backed IO implementation; `onBrokenPipe` is called when the reader of stdout has gone away. */
export function createProcessCliIo(onBrokenPipe: () => void): CliIo {
    let stdinPromise: Promise<string> | undefined;
    let promptLineIterator: AsyncIterator<string> | undefined;
    const stdout = createProcessOutput(process.stdout.fd, process.stdout, onBrokenPipe);
    // Progress nobody reads is no reason to stop a command whose result still has a reader.
    const stderr = createProcessOutput(process.stderr.fd, process.stderr, () => undefined);
    // A terminal that says it is dumb cannot move its cursor, so prompts there stay line by line.
    if (process.stdin.isTTY && process.stderr.isTTY && process.env.TERM !== 'dumb') {
        processTerminal = createProcessTerminal({
            input: process.stdin,
            write: (text) => stderr.write(text),
            measure: () => ({ columns: process.stderr.columns, rows: process.stderr.rows, color: !process.env.NO_COLOR }),
            releaseInput: () => {
                promptLines?.close();
                promptLines = undefined;
                promptLineIterator = undefined;
            },
            // Raised as the terminal would have raised it: to this process's own handler at once, since a signal sent
            // here arrives only after the event loop has had the chance to end, or with its own effect when none is left.
            interrupt: () => {
                if (!process.emit('SIGINT', 'SIGINT')) process.kill(process.pid, 'SIGINT');
            },
            holdEscape: (release) => {
                const timer = setTimeout(release, ESCAPE_HOLD_MILLISECONDS);
                return () => clearTimeout(timer);
            },
        });
    }
    const processIo: CliIo = {
        env: process.env,
        stdoutIsTTY: Boolean(process.stdout.isTTY),
        stderrIsTTY: Boolean(process.stderr.isTTY),
        stdinIsTTY: Boolean(process.stdin.isTTY),
        terminal: processTerminal,
        platform: process.platform,
        hostname: hostname(),
        accountHomeDirectory: () => {
            try {
                return homedir() || undefined;
            } catch {
                // An account the system has no record of, as in a container run under an arbitrary user id.
                return undefined;
            }
        },
        isProcessRunning: (processId) => {
            try {
                // Signal 0 is delivered to nobody; it only reports whether the process exists.
                return process.kill(processId, 0);
            } catch (error) {
                return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
            }
        },
        cwd: () => process.cwd(),
        inspectPath: async (path) => {
            try {
                const stats = await lstat(path);
                if (stats.isSymbolicLink()) return { kind: 'symlink', target: await readlink(path) };
                return stats.isDirectory() ? { kind: 'directory' } : { kind: 'other', mode: stats.mode & 0o777 };
            } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { kind: 'missing' };
                throw error;
            }
        },
        realPath: async (path) => {
            try {
                return await realpath(path);
            } catch (error) {
                if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
                throw error;
            }
        },
        mkdir: async (path, options) => {
            if (options?.mode !== undefined) await rejectDirectoryLinkLeaf(path);
            await mkdir(path, { recursive: true, mode: options?.mode });
            if (options?.mode !== undefined) await chmodDirectoryDescriptor(path, options.mode);
        },
        createExclusiveFile: async (path, contents, options) => {
            let handle;
            try {
                handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, options?.mode);
            } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
                throw error;
            }
            try {
                // The mode given to `open` is reduced by the umask.
                if (options?.mode !== undefined) await handle.chmod(options.mode);
                await handle.writeFile(contents, 'utf8');
            } finally {
                await handle.close();
            }
            return true;
        },
        readFile: (path, options) => readUtf8FileWithLimit(path, options),
        readFileBytes: (path, maximumBytes) => readFileBytesWithLimit(path, maximumBytes),
        readStdinBytes: (maximumBytes) => readBoundedBytes(process.stdin, maximumBytes),
        onInterrupt: (handler) => {
            const unsubscribe = (): void => {
                process.off('SIGINT', onSignal);
                process.off('SIGTERM', onSignal);
            };
            // Unsubscribing first restores the signals' own effect: the next one ends the process.
            const onSignal = (signal: CliInterruptSignal): void => {
                unsubscribe();
                handler(signal);
            };
            process.on('SIGINT', onSignal);
            process.on('SIGTERM', onSignal);
            return unsubscribe;
        },
        promptLine: async (question) => {
            stderr.write(question);
            promptLines ??= createInterface({ input: process.stdin, terminal: false });
            promptLineIterator ??= promptLines[Symbol.asyncIterator]();
            const next = await promptLineIterator.next();
            return next.done === true ? undefined : next.value;
        },
        listDirectory: async (path) => {
            try {
                return await readdir(path);
            } catch {
                return undefined;
            }
        },
        readStdin: (options) => {
            stdinPromise ??=
                options?.maxBytes === undefined ? readUnboundedProcessStdin() : readBoundedUtf8Chunks(process.stdin, options.maxBytes);
            return stdinPromise;
        },
        removeFile: async (path) => {
            await rm(path, { force: true });
        },
        removeDirectoryLink: (path) => removeDirectoryLink(path),
        removeDirectory: (path) => rm(path, { recursive: true }),
        renameFile: (temporaryPath, path) => rename(temporaryPath, path),
        runCommand: (command, args, options) => runChildProcess(command, args, processIo.env, options),
        symlinkDirectory: async (target, path) => {
            await symlink(target, path, directoryLinkType(process.platform));
        },
        writeFile: async (path, contents, options) => {
            await writeFile(path, contents, { encoding: 'utf8', mode: options?.mode });
            if (options?.mode !== undefined) await chmod(path, options.mode);
        },
        stageFile,
        findUnwritableParent,
        writeStdout: (text) => stdout.write(text),
        writeStdoutBytes: (bytes) => stdout.write(bytes),
        writeStderr: (text) => stderr.write(text),
        flushOutput: async () => {
            await stdout.flush();
            await stderr.flush();
        },
    };
    return processIo;
}

/** True for the IO object the real process runs on, which selects the real filesystem's no-follow implementation. */
export function isProcessBackedCliIo(io: CliIo): boolean {
    return io.env === process.env;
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
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(command, [...args], { stdio: 'pipe', env: { ...(options?.env ?? environment) } });
        } catch (error) {
            // Some failures to start are thrown instead of emitted, such as an argument holding a null byte.
            const errorCode = error instanceof Error && 'code' in error ? String(error.code) : undefined;
            resolve({ code: null, stdout: '', stderr: '', termination: 'spawn_error', errorCode });
            return;
        }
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

/** Writes command help and parser diagnostics through the shared output boundary. */
export function createCommanderOutput(io: CliIo): OutputConfiguration {
    return {
        // Help names commands to run next; under `--profile` or `MODEM_PROFILE` they name that profile.
        writeOut: (text) => io.writeStdout(pinProfileInProse(text, getActiveProfile(io))),
        writeErr: (text) => io.writeStderr(pinProfileInProse(text, getActiveProfile(io))),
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
    const format: unknown = actionCommand.getOptionValue('format');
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
    const effectiveFormat = resolveCliOutputFormat(io, format);
    const pinned = pinProfileInPayload(data, getActiveProfile(io));
    if (effectiveFormat === 'text') {
        writeCliText(io, renderGenericText(toCliProtocolValue(pinned)));
        return;
    }
    writeJsonPayload(io, createCliSuccessEnvelope(pinned, meta), effectiveFormat);
}

/**
 * The one rule that picks an output format: an explicit `--format`/`--json` wins; otherwise a terminal gets
 * text for a person and anything else (a pipe, a file, an agent's capture) gets the JSON envelope.
 */
export function resolveCliOutputFormat(io: CliIo, format: CliOutputFormat | undefined): CliOutputFormat {
    return format ?? (io.stdoutIsTTY ? 'text' : 'json');
}

/** Writes rendered text to stdout with terminal control sequences made inert and exactly one trailing newline. */
export function writeCliText(io: CliIo, text: string): void {
    if (text.length === 0) return;
    io.writeStdout(`${renderTerminalSafeText(text, { preserveLineFeeds: true }).replace(/\n+$/u, '')}\n`);
}

/** Converts a payload to plain JSON values for generic rendering; anything JSON cannot carry renders as nothing. */
export function toCliProtocolValue<Payload>(payload: Payload): CliProtocolValue | undefined {
    if (payload === undefined) return undefined;
    let decoded;
    try {
        decoded = JSON.parse(JSON.stringify(payload));
    } catch {
        return undefined;
    }
    return cliProtocolValueSchema.safeParse(decoded).data;
}

/** Validates the stable output format names accepted on the command line. */
export function parseCliOutputFormat(value: string): CliOutputFormat {
    const result = cliOutputFormatSchema.safeParse(value);
    if (!result.success) throw new InvalidArgumentError('format must be text, json, pretty, or jsonl');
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

    const payload = createOutgoingCliFailureEnvelope(io, error);
    if (error.failureStream === 'stderr') {
        const serialized = JSON.stringify(payload);
        io.writeStderr(`${io.stderrIsTTY ? renderTerminalSafeText(serialized, { preserveLineFeeds: true }) : serialized}\n`);
        return;
    }
    const effectiveFormat = resolveCliOutputFormat(io, format);
    if (effectiveFormat === 'text') {
        // A person reads the failure on stderr; stdout stays empty so a redirected result is never an error document.
        io.writeStderr(`${renderTerminalSafeText(renderFailureText(payload), { preserveLineFeeds: true })}\n`);
        return;
    }
    const serialized = JSON.stringify(payload, undefined, effectiveFormat === 'pretty' ? 2 : undefined);
    io.writeStdout(`${io.stdoutIsTTY ? renderTerminalSafeText(serialized, { preserveLineFeeds: true }) : serialized}\n`);
}
