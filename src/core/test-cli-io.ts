import path from 'node:path';
import { assertTextWithinReadLimit } from '../safety/bounded-text-input.ts';
import type { CliCommandResult, CliIo } from './cli-io.ts';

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

/** Scripted child-process behaviour keyed by the command name the CLI would spawn. */
export type TestCliCommandHandler = (call: TestCliCommandCall) => CliCommandResult;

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
    /** Masked prompts the CLI issued, in order. */
    readonly secretPrompts: string[];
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
        /** Secrets returned by successive `promptSecret` calls. Exhausting the queue throws. */
        secrets?: readonly string[];
        /** Scripted child processes. An unhandled command behaves like a missing binary. */
        runCommand?: TestCliCommandHandler;
    } = {},
): TestCliIo {
    const stdout: string[] = [];
    const stdoutBytes: Uint8Array[] = [];
    const stderr: string[] = [];
    const stdinReads = { count: 0 };
    const commands: TestCliCommandCall[] = [];
    const secretPrompts: string[] = [];
    const pendingSecrets = [...(options.secrets ?? [])];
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
        secretPrompts,
        cwd: () => currentDirectory,
        inspectPath: async (filePath) => {
            const normalizedPath = normalizeTestPath(filePath, currentDirectory);
            const linkTarget = links.get(normalizedPath);
            if (linkTarget !== undefined) return { kind: 'symlink', target: linkTarget };
            if (files.has(normalizedPath)) return { kind: 'other' };
            return { kind: 'missing' };
        },
        mkdir: async () => undefined,
        promptSecret: async (prompt) => {
            secretPrompts.push(prompt);
            const secret = pendingSecrets.shift();
            if (secret === undefined) throw new Error(`Test secret prompt has no queued answer: ${prompt}`);
            return secret;
        },
        readFile: async (filePath, readOptions) => {
            const contents = files.get(normalizeTestPath(filePath, currentDirectory));
            if (contents === undefined) throw new Error(`Test file missing: ${filePath}`);
            return assertTextWithinReadLimit(contents, readOptions);
        },
        readStdin: async (readOptions) => {
            stdinReads.count += 1;
            return assertTextWithinReadLimit(options.stdin ?? '', readOptions);
        },
        removeFile: async (filePath) => {
            files.delete(normalizeTestPath(filePath, currentDirectory));
        },
        removeDirectoryLink: async (filePath) => {
            links.delete(normalizeTestPath(filePath, currentDirectory));
        },
        renameFile: async (temporaryPath, filePath) => {
            const from = normalizeTestPath(temporaryPath, currentDirectory);
            const contents = files.get(from);
            if (contents === undefined) throw new Error(`Test rename source missing: ${temporaryPath}`);
            files.delete(from);
            files.set(normalizeTestPath(filePath, currentDirectory), contents);
        },
        runCommand: async (command, args, commandOptions) => {
            let call: TestCliCommandCall = { command, args: [...args] };
            if (commandOptions?.stdin !== undefined) call = { ...call, stdin: commandOptions.stdin };
            if (commandOptions?.env !== undefined) call = { ...call, env: commandOptions.env };
            commands.push(call);
            // No handler behaves like a host without a default browser opener.
            return (
                options.runCommand?.(call) ?? {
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

/** Creates command IO backed by the same stored credential file production commands read. */
export function createAuthenticatedTestCliIo(options: Parameters<typeof createTestCliIo>[0] = {}): TestCliIo {
    return createTestCliIo({
        ...options,
        env: { ...options.env, HOME: TEST_CLI_HOME },
        files: {
            ...options.files,
            [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({ api_key: TEST_CLI_API_KEY }),
        },
    });
}

/** Makes fake file paths behave like process-relative Node filesystem paths. */
function normalizeTestPath(filePath: string, currentDirectory: string): string {
    return path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(currentDirectory, filePath);
}
