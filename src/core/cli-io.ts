/** Options for secure CLI-created directories. */
export interface CliMkdirOptions {
    readonly mode?: number;
}

/** Options for secure CLI-created output files. */
export interface CliWriteFileOptions {
    readonly mode?: number;
}

/** Optional source-byte bound for text reads; the limit is enforced before decoded text is retained. */
export interface CliReadTextOptions {
    readonly maxBytes?: number;
}

/** Safe path state required by bundled skill status and installation. */
export type CliPathState =
    | { readonly kind: 'missing' }
    | { readonly kind: 'directory' }
    /** `mode` holds the permission bits, for a caller that replaces the file. */
    | { readonly kind: 'other'; readonly mode?: number }
    | { readonly kind: 'symlink'; readonly target: string };

/** Result of one child process run through the {@link CliIo.runCommand} seam. */
export interface CliCommandResult {
    /** Exit status, or `null` when the process could not start or timed out. */
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly termination?: 'spawn_error' | 'timeout' | 'output_limit';
    readonly errorCode?: string;
}

/** Options accepted when running a child process. */
export interface CliRunCommandOptions {
    /** Text written to the child process stdin before it is closed. */
    readonly stdin?: string;
    /** Kills the child and reports a timeout termination when it hangs. */
    readonly timeoutMs?: number;
    /** Kills the child when either captured output stream crosses this UTF-8 byte limit. */
    readonly maximumOutputBytes?: number;
    /** Complete child environment override; omitted variables are not inherited. */
    readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The signals that ask the CLI to stop: Ctrl-C, and what process managers and agent harnesses send. */
export type CliInterruptSignal = 'SIGINT' | 'SIGTERM';

/** A private file being written beside its destination, which it reaches whole or not at all. */
export interface CliStagedFile {
    write(chunk: Uint8Array): Promise<void>;
    /** Moves the finished file to its destination and returns true, or false when something is already there. */
    publish(): Promise<boolean>;
    /** Removes whatever was staged. Safe to call at any time and more than once; a published file is kept. */
    discard(): Promise<void>;
}

/** Why no file can be created at a path: the nearest existing thing above it, and what is wrong with it. */
export interface CliUnwritableParent {
    readonly path: string;
    readonly reason: 'not_a_directory' | 'not_writable';
}

/** One key a person pressed, as far as a prompt tells keys apart; `text` is anything printable. */
export type CliKey =
    | { readonly kind: 'up' | 'down' | 'enter' | 'space' | 'backspace' | 'escape' }
    | { readonly kind: 'text'; readonly text: string };

/** How a span of a drawn line is emphasized. `accent` is the one color; a terminal asked for none shows the text alone. */
export type CliTextStyle = 'bold' | 'dim' | 'accent';

/** Part of a drawn line: text, with at most one emphasis. */
export interface CliStyledSpan {
    readonly text: string;
    readonly style?: CliTextStyle;
}

/** One line drawn on the terminal. It never holds a line feed. */
export type CliStyledLine = readonly CliStyledSpan[];

/** A block of lines a prompt redraws in place while stdin delivers single keys. */
export interface CliLiveFrame {
    /** Replaces what this frame drew before. A line wider than the terminal is cut, never wrapped. */
    draw(lines: readonly CliStyledLine[]): void;
    /** The next key pressed; undefined once input has ended. */
    readKey(): Promise<CliKey | undefined>;
    /** Leaves the last lines on screen and returns stdin to whole lines. Safe to call more than once. */
    close(): void;
}

/** stderr as a terminal that shows emphasis and can be redrawn, with stdin as its keyboard. */
export interface CliTerminal {
    readonly columns: number;
    readonly rows: number;
    /** Writes lines that stay on screen. */
    print(lines: readonly CliStyledLine[]): void;
    /** Starts a frame; nothing else may write to the terminal until it is closed. */
    openFrame(): CliLiveFrame;
}

/** Minimal process-independent IO boundary used by configuration, output, credential, and skill commands. */
export interface CliIo {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly stdoutIsTTY: boolean;
    readonly stderrIsTTY: boolean;
    /** True when standard input is an interactive terminal. */
    readonly stdinIsTTY: boolean;
    /**
     * Present when stdin and stderr are both a terminal that can redraw lines, which is what a prompt answered
     * with single keys needs. Without it, ask with {@link CliIo.promptLine}.
     */
    readonly terminal?: CliTerminal;
    /** Host platform, used to select the default browser opener. */
    readonly platform: NodeJS.Platform;
    /** This machine's name, which says whether a process id written to a shared file can be looked up here. */
    readonly hostname: string;
    /** The home directory the operating system records for the account, or undefined when it has none. */
    accountHomeDirectory(): string | undefined;
    /** Whether a process with this id is running on this machine; true when the platform cannot tell. */
    isProcessRunning(processId: number): boolean;
    cwd(): string;
    inspectPath(path: string): Promise<CliPathState>;
    /** Follows every link in `path` to the path it names; undefined when nothing exists there. */
    realPath(path: string): Promise<string | undefined>;
    mkdir(path: string, options?: CliMkdirOptions): Promise<void>;
    /**
     * Creates `path` only when nothing exists there, returning false instead of replacing it. Used as a
     * cross-process lock, so creation and the existence check are one filesystem operation.
     */
    createExclusiveFile(path: string, contents: string, options?: CliWriteFileOptions): Promise<boolean>;
    /**
     * Calls `handler` for the first interrupt signal instead of letting it kill the process. A second signal
     * kills it as usual, so a command that does not stop can always be stopped. Returns the unsubscribe function.
     */
    onInterrupt(handler: (signal: CliInterruptSignal) => void): () => void;
    /**
     * Writes `question` to stderr and reads one answer line from stdin. Works on a terminal and on a pipe;
     * resolves undefined when stdin ends before a line arrives.
     */
    promptLine(question: string): Promise<string | undefined>;
    /** Lists the entry names of a directory, or undefined when it does not exist or is not a directory. */
    listDirectory(path: string): Promise<readonly string[] | undefined>;
    readFile(path: string, options?: CliReadTextOptions): Promise<string>;
    /** Reads stdin with an optional byte bound; pipe lifetime remains caller-controlled and has no idle timeout. */
    readStdin(options?: CliReadTextOptions): Promise<string>;
    /** Reads a regular file unchanged, refusing one larger than `maximumBytes`. */
    readFileBytes(path: string, maximumBytes: number): Promise<Uint8Array<ArrayBuffer>>;
    /** Reads all of stdin unchanged, refusing more than `maximumBytes`. */
    readStdinBytes(maximumBytes: number): Promise<Uint8Array<ArrayBuffer>>;
    removeFile(path: string): Promise<void>;
    /** Removes a directory link without following it, so a stale skill link can be repaired in place. */
    removeDirectoryLink(path: string): Promise<void>;
    /** Deletes a directory this CLI wrote and everything beneath it, never following a link inside it. */
    removeDirectory(path: string): Promise<void>;
    /**
     * Atomically renames `temporaryPath` to `path`: a file over an existing file, so a credential is never
     * half-written, or a directory or link onto a free path, so a skill copy appears whole.
     */
    renameFile(temporaryPath: string, path: string): Promise<void>;
    /** Runs a bounded child process directly without a shell. */
    runCommand(command: string, args: readonly string[], options?: CliRunCommandOptions): Promise<CliCommandResult>;
    /** Links a directory. Windows gets a junction, which needs none of the privileges a directory symlink does. */
    symlinkDirectory(target: string, path: string): Promise<void>;
    writeFile(path: string, contents: string, options?: CliWriteFileOptions): Promise<void>;
    /**
     * Starts a mode-0600 file that appears at `path` only when published, creating missing parent directories.
     * Nothing already at `path` is ever replaced or followed.
     */
    stageFile(path: string): Promise<CliStagedFile>;
    /** Finds what would stop a file being created at `path`; undefined when nothing is known to. */
    findUnwritableParent(path: string): Promise<CliUnwritableParent | undefined>;
    /**
     * The three writers throw `CLI_OUTPUT_WRITE_FAILED` when the text could not be written. A pipe or a terminal may
     * report that late; `flushOutput` waits for it.
     */
    writeStdout(text: string): void;
    /** Writes native response bytes without a UTF-8 decode/re-encode round trip. */
    writeStdoutBytes(bytes: Uint8Array): void;
    writeStderr(text: string): void;
    /** Resolves once everything written was accepted; rejects with a `CLI_OUTPUT_WRITE_FAILED` no writer has thrown yet. */
    flushOutput(): Promise<void>;
}
