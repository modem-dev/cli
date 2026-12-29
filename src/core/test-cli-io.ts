import path from 'node:path';
import { Readable } from 'node:stream';
import { readBoundedBytes, readBoundedUtf8Chunks } from '../safety/bounded-text-input.ts';
import type { CliCommandResult, CliInterruptSignal, CliIo, CliKey, CliPathState, CliReadTextOptions, CliStyledLine } from './cli-io.ts';

/** `HOME` shared by tests that need a stored credential to already exist on disk. */
export const TEST_CLI_HOME = '/home/test';
/** The machine name every test IO reports. */
export const TEST_CLI_HOSTNAME = 'test-host';
/** The stored API key `createAuthenticatedTestCliIo` writes under {@link TEST_CLI_HOME}. */
export const TEST_CLI_API_KEY = 'modem_test_key';
/** Where production resolves the credential file for {@link TEST_CLI_HOME}: `~/.modem/credentials.json`. */
export const TEST_CLI_CREDENTIAL_PATH = `${TEST_CLI_HOME}/.modem/credentials.json`;

const NAMED_KEYS: readonly CliKey[] = [
    { kind: 'up' },
    { kind: 'down' },
    { kind: 'enter' },
    { kind: 'space' },
    { kind: 'backspace' },
    { kind: 'escape' },
];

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
    /** Every frame a key-driven prompt drew, in order, as the lines of text it showed. */
    readonly frames: string[][];
    /** Delivers a signal (Ctrl-C by default) to every subscribed interrupt handler. */
    interrupt(signal?: CliInterruptSignal): void;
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
        /** The account's own home directory, used when `env` has no `HOME`. */
        accountHome?: string;
        /** Process ids `isProcessRunning` reports as gone. */
        endedProcesses?: readonly number[];
        /** Scripted child processes. An unhandled command behaves like a missing binary. */
        runCommand?: TestCliCommandHandler;
        /** Answers returned by successive `promptLine` calls; once exhausted, stdin has ended. */
        answers?: readonly string[];
        /**
         * Makes the IO a terminal that prompts can redraw, and scripts the keys pressed there: `up`, `down`, `enter`,
         * `space`, `backspace`, `escape`, or any other string as typed text. `ctrl-c` interrupts as a terminal
         * does: the frame is closed, the signal is raised, and no key arrives. Once exhausted, input has ended.
         */
        keys?: readonly string[];
        /** Size of that terminal; 80 columns by 24 rows unless given. */
        terminalColumns?: number;
        terminalRows?: number;
    } = {},
): TestCliIo {
    const stdout: string[] = [];
    const stdoutBytes: Uint8Array[] = [];
    const stderr: string[] = [];
    const stdinReads = { count: 0 };
    const commands: TestCliCommandCall[] = [];
    const prompts: string[] = [];
    const pendingAnswers = [...(options.answers ?? [])];
    const frames: string[][] = [];
    const pendingKeys = [...(options.keys ?? [])];
    const toText = (lines: readonly CliStyledLine[]): string[] => lines.map((line) => line.map((span) => span.text).join(''));
    const interruptHandlers = new Set<(signal: CliInterruptSignal) => void>();
    const currentDirectory = options.cwd ?? '/workspace';
    const files = new Map(
        Object.entries(options.files ?? {}).map(([filePath, contents]) => [normalizeTestPath(filePath, currentDirectory), contents]),
    );
    const links = new Map<string, string>();
    const inspectPath = async (filePath: string): Promise<CliPathState> => {
        const normalizedPath = normalizeTestPath(filePath, currentDirectory);
        const linkTarget = links.get(normalizedPath);
        if (linkTarget !== undefined) return { kind: 'symlink', target: linkTarget };
        if (files.has(normalizedPath)) return { kind: 'other' };
        // A directory exists here only implicitly, as the parent of a stored file or link.
        if ([...files.keys(), ...links.keys()].some((entry) => entry.startsWith(`${normalizedPath}/`))) return { kind: 'directory' };
        return { kind: 'missing' };
    };
    return {
        env: options.env ?? {},
        stdoutIsTTY: options.stdoutIsTTY ?? false,
        stderrIsTTY: options.stderrIsTTY ?? false,
        stdinIsTTY: options.stdinIsTTY ?? false,
        platform: options.platform ?? 'linux',
        hostname: TEST_CLI_HOSTNAME,
        terminal:
            options.keys === undefined
                ? undefined
                : {
                      columns: options.terminalColumns ?? 80,
                      rows: options.terminalRows ?? 24,
                      print: (lines) => {
                          stderr.push(...toText(lines).map((line) => `${line}\n`));
                      },
                      openFrame: () => {
                          let shown: string[] = [];
                          // What a closed frame leaves on screen is part of what the person read.
                          const close = (): void => {
                              stderr.push(...shown.map((line) => `${line}\n`));
                              shown = [];
                          };
                          return {
                              draw: (lines) => {
                                  shown = toText(lines);
                                  frames.push(shown);
                              },
                              readKey: () => {
                                  const key = pendingKeys.shift();
                                  if (key !== 'ctrl-c') {
                                      const named = NAMED_KEYS.find((candidate) => candidate.kind === key);
                                      return Promise.resolve(key === undefined ? undefined : (named ?? { kind: 'text', text: key }));
                                  }
                                  close();
                                  for (const handler of interruptHandlers) handler('SIGINT');
                                  return new Promise<never>(() => undefined);
                              },
                              close,
                          };
                      },
                  },
        accountHomeDirectory: () => options.accountHome,
        isProcessRunning: (processId) => options.endedProcesses?.includes(processId) !== true,
        stdout,
        stdoutBytes,
        stderr,
        stdinReads,
        files,
        links,
        commands,
        prompts,
        frames,
        interrupt: (signal = 'SIGINT') => {
            for (const handler of interruptHandlers) handler(signal);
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
        inspectPath,
        realPath: async (filePath) => {
            // Only the last component can be a link here; a chain of links is followed to its end.
            let current = normalizeTestPath(filePath, currentDirectory);
            for (let target = links.get(current); target !== undefined; target = links.get(current)) {
                current = path.resolve(path.dirname(current), target);
            }
            return (await inspectPath(current)).kind === 'missing' ? undefined : current;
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
        readFileBytes: async (filePath, maximumBytes) => {
            const contents = files.get(normalizeTestPath(filePath, currentDirectory));
            if (contents === undefined) throw new Error(`Test file missing: ${filePath}`);
            return readBoundedBytes(Readable.from([contents]), maximumBytes);
        },
        readStdinBytes: async (maximumBytes) => {
            stdinReads.count += 1;
            return readBoundedBytes(Readable.from([options.stdin ?? '']), maximumBytes);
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
        stageFile: async (filePath) => {
            const normalizedPath = normalizeTestPath(filePath, currentDirectory);
            const chunks: Uint8Array[] = [];
            return {
                write: async (chunk) => {
                    chunks.push(chunk.slice());
                },
                publish: async () => {
                    if (files.has(normalizedPath) || links.has(normalizedPath)) return false;
                    files.set(normalizedPath, Buffer.concat(chunks).toString('utf8'));
                    return true;
                },
                discard: async () => undefined,
            };
        },
        findUnwritableParent: async (filePath) => {
            let parent = path.dirname(normalizeTestPath(filePath, currentDirectory));
            while (parent !== path.dirname(parent)) {
                if (files.has(parent)) return { path: parent, reason: 'not_a_directory' };
                parent = path.dirname(parent);
            }
            return undefined;
        },
        writeStdout: (text) => stdout.push(text),
        writeStdoutBytes: (bytes) => stdoutBytes.push(Uint8Array.from(bytes)),
        writeStderr: (text) => stderr.push(text),
        flushOutput: async () => undefined,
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
