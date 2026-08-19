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

/** Safe path state required by bundled skill status and link installation. */
export type CliPathState =
    | { readonly kind: 'missing' }
    | { readonly kind: 'directory' | 'other' }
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

/** Minimal process-independent IO boundary used by configuration, output, credential, and skill commands. */
export interface CliIo {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly stdoutIsTTY: boolean;
    readonly stderrIsTTY: boolean;
    /** True when standard input is an interactive terminal, so a masked secret prompt is possible. */
    readonly stdinIsTTY: boolean;
    /** Host platform, used to select the default browser opener. */
    readonly platform: NodeJS.Platform;
    cwd(): string;
    inspectPath(path: string): Promise<CliPathState>;
    mkdir(path: string, options?: CliMkdirOptions): Promise<void>;
    /** Reads one secret from the terminal without echoing it. Rejects when stdin is not interactive. */
    promptSecret(prompt: string): Promise<string>;
    readFile(path: string, options?: CliReadTextOptions): Promise<string>;
    /** Reads stdin with an optional byte bound; pipe lifetime remains caller-controlled and has no idle timeout. */
    readStdin(options?: CliReadTextOptions): Promise<string>;
    removeFile(path: string): Promise<void>;
    /** Removes a directory link without following it, so a stale skill link can be repaired in place. */
    removeDirectoryLink(path: string): Promise<void>;
    /** Atomically replaces `path` with `temporaryPath`, so a credential is never half-written. */
    renameFile(temporaryPath: string, path: string): Promise<void>;
    /** Runs a bounded child process directly without a shell. */
    runCommand(command: string, args: readonly string[], options?: CliRunCommandOptions): Promise<CliCommandResult>;
    /** Links a directory. Windows gets a junction, which needs none of the privileges a directory symlink does. */
    symlinkDirectory(target: string, path: string): Promise<void>;
    writeFile(path: string, contents: string, options?: CliWriteFileOptions): Promise<void>;
    writeStdout(text: string): void;
    /** Writes native response bytes without a UTF-8 decode/re-encode round trip. */
    writeStdoutBytes(bytes: Uint8Array): void;
    writeStderr(text: string): void;
}
