import path from 'node:path';
import { Readable } from 'node:stream';
import { readBoundedUtf8Chunks } from '../safety/bounded-text-input.ts';
import type { CliCommandResult, CliIo, CliReadTextOptions } from './cli-io.ts';

/** `HOME` shared by tests that need a stored credential to already exist on disk. */
export const TEST_CLI_HOME = '/home/test';
/** The stored API key `createAuthenticatedTestCliIo` writes under {@link TEST_CLI_HOME}. */
export const TEST_CLI_API_KEY = 'modem_test_key';
/** Where production resolves the credential file for {@link TEST_CLI_HOME}: `~/.modem/credentials.json`. */
export const TEST_CLI_CREDENTIAL_PATH = `${TEST_CLI_HOME}/.modem/credentials.json`;

/** One recorded child-process invocation, so tests can assert secrets never reached `argv`. */
export interface TestCliCommandCall {
    readonly command: string;
    readonly args: readonly string[];
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Scripted child-process behaviour keyed by the command name the CLI would spawn. `files` is the fake
 * filesystem, for a scripted program that changes a file the way the real one would.
 */
export type TestCliCommandHandler = (call: TestCliCommandCall, files: Map<string, string>) => CliCommandResult | undefined;

/** Mutable fake IO state used by colocated CLI tests without module mocking. */
export interface TestCliIo extends CliIo {
    readonly stdout: string[];
    readonly stdoutBytes: Uint8Array[];
    readonly stderr: string[];
    readonly stdinReads: { count: number };
    readonly files: Map<string, string>;
    readonly links: Map<string, string>;
    /** Every `runCommand` call in order, including the stdin payload each received. */
    readonly commands: TestCliCommandCall[];
    /** Questions `promptLine` asked, in order. */
    readonly prompts: string[];
    /** Delivers Ctrl-C to every subscribed interrupt handler. */
    interrupt(): void;
}

/** Creates deterministic in-memory CLI IO with optional environment, files, and TTY modes. */
export function createTestCliIo(
    options: {
        env?: Record<string, string | undefined>;
        files?: Record<string, string>;
        stdin?: string;
        cwd?: string;
        stdoutIsTTY?: boolean;
        stderrIsTTY?: boolean;
        stdinIsTTY?: boolean;
        platform?: NodeJS.Platform;
        /** Scripted child processes. An unhandled command behaves like a missing binary. */
        runCommand?: TestCliCommandHandler;
        /** Answers returned by successive `promptLine` calls; once exhausted, stdin has ended. */
        answers?: readonly string[];
    } = {},
): TestCliIo {
    const stdout: string[] = [];
    const stdoutBytes: Uint8Array[] = [];
    const stderr: string[] = [];
    const stdinReads = { count: 0 };
    const commands: TestCliCommandCall[] = [];
    const prompts: string[] = [];
    const pendingAnswers = [...(options.answers ?? [])];
    const interruptHandlers = new Set<() => void>();
    const currentDirectory = options.cwd ?? '/workspace';
    const files = new Map(
        Object.entries(options.files ?? {}).map(([filePath, contents]) => [normalizeTestPath(filePath, currentDirectory), contents]),
    );
    const links = new Map<string, string>();
    return {
        env: options.env ?? {},
        stdoutIsTTY: options.stdoutIsTTY ?? false,
        stderrIsTTY: options.stderrIsTTY ?? false,
        stdinIsTTY: options.stdinIsTTY ?? false,
        platform: options.platform ?? 'linux',
        stdout,
        stdoutBytes,
        stderr,
        stdinReads,
        files,
        links,
        commands,
        prompts,
        interrupt: () => {
            for (const handler of interruptHandlers) handler();
        },
        onInterrupt: (handler) => {
            interruptHandlers.add(handler);
            return () => interruptHandlers.delete(handler);
        },
        promptLine: async (question) => {
            prompts.push(question);
            stderr.push(question);
            return pendingAnswers.shift();
        },
        listDirectory: async (directoryPath) => {
            const prefix = `${normalizeTestPath(directoryPath, currentDirectory).replace(/\/$/u, '')}/`;
            const names = new Set<string>();
            for (const filePath of [...files.keys(), ...links.keys()]) {
                if (filePath.startsWith(prefix)) names.add(filePath.slice(prefix.length).split('/')[0] ?? '');
            }
            return names.size === 0 ? undefined : [...names].sort();
        },
        cwd: () => currentDirectory,
        inspectPath: async (filePath) => {
            const normalizedPath = normalizeTestPath(filePath, currentDirectory);
            const linkTarget = links.get(normalizedPath);
            if (linkTarget !== undefined) return { kind: 'symlink', target: linkTarget };
            if (files.has(normalizedPath)) return { kind: 'other' };
            // A directory exists here only implicitly, as the parent of a stored file or link.
            if ([...files.keys(), ...links.keys()].some((entry) => entry.startsWith(`${normalizedPath}/`))) return { kind: 'directory' };
            return { kind: 'missing' };
        },
        mkdir: async () => undefined,
        createExclusiveFile: async (filePath, contents) => {
            const normalizedPath = normalizeTestPath(filePath, currentDirectory);
            if (files.has(normalizedPath)) return false;
            files.set(normalizedPath, contents);
            return true;
        },
        readFile: async (filePath, readOptions) => {
            const contents = files.get(normalizeTestPath(filePath, currentDirectory));
            if (contents === undefined) throw new Error(`Test file missing: ${filePath}`);
            return readTestText(contents, readOptions);
        },
        readStdin: async (readOptions) => {
            stdinReads.count += 1;
            return readTestText(options.stdin ?? '', readOptions);
        },
        removeFile: async (filePath) => {
            files.delete(normalizeTestPath(filePath, currentDirectory));
        },
        removeDirectoryLink: async (filePath) => {
            links.delete(normalizeTestPath(filePath, currentDirectory));
        },
        removeDirectory: async (directoryPath) => {
            const normalizedPath = normalizeTestPath(directoryPath, currentDirectory);
            for (const entries of [files, links]) {
                for (const entry of [...entries.keys()]) {
                    if (entry === normalizedPath || entry.startsWith(`${normalizedPath}/`)) entries.delete(entry);
                }
            }
        },
        renameFile: async (temporaryPath, filePath) => {
            const from = normalizeTestPath(temporaryPath, currentDirectory);
            const to = normalizeTestPath(filePath, currentDirectory);
            let moved = false;
            // A file or link moves by its own key; a directory moves every entry stored beneath it.
            for (const entries of [files, links]) {
                for (const [entry, value] of [...entries]) {
                    if (entry !== from && !entry.startsWith(`${from}/`)) continue;
                    entries.delete(entry);
                    entries.set(`${to}${entry.slice(from.length)}`, value);
                    moved = true;
                }
            }
            if (!moved) throw new Error(`Test rename source missing: ${temporaryPath}`);
        },
        runCommand: async (command, args, commandOptions) => {
            let call: TestCliCommandCall = { command, args: [...args] };
            if (commandOptions?.stdin !== undefined) call = { ...call, stdin: commandOptions.stdin };
            if (commandOptions?.env !== undefined) call = { ...call, env: commandOptions.env };
            commands.push(call);
            // No handler behaves like a host without a default browser opener.
            return (
                options.runCommand?.(call, files) ?? {
                    code: null,
                    stdout: '',
                    stderr: '',
                    termination: 'spawn_error',
                    errorCode: 'ENOENT',
                }
            );
        },
        symlinkDirectory: async (target, filePath) => {
            links.set(normalizeTestPath(filePath, currentDirectory), target);
        },
        writeFile: async (filePath, contents) => {
            files.set(normalizeTestPath(filePath, currentDirectory), contents);
        },
        writeStdout: (text) => stdout.push(text),
        writeStdoutBytes: (bytes) => stdoutBytes.push(Uint8Array.from(bytes)),
        writeStderr: (text) => stderr.push(text),
    };
}

/** Creates command IO authenticated the way CI is: an org API key in the environment, nothing stored on disk. */
export function createAuthenticatedTestCliIo(options: Parameters<typeof createTestCliIo>[0] = {}): TestCliIo {
    return createTestCliIo({
        ...options,
        env: { MODEM_API_KEY: TEST_CLI_API_KEY, ...options.env, HOME: TEST_CLI_HOME },
    });
}

/** Makes fake file paths behave like process-relative Node filesystem paths. */
function normalizeTestPath(filePath: string, currentDirectory: string): string {
    return path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(currentDirectory, filePath);
}

/** Serves in-memory text through the production byte limit when the caller asks for one. */
async function readTestText(contents: string, options?: CliReadTextOptions): Promise<string> {
    if (options?.maxBytes === undefined) return contents;
    return readBoundedUtf8Chunks(Readable.from([contents]), options.maxBytes);
}
