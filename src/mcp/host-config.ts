import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { requireHomeDirectory } from '../core/home-directory.ts';
import { renderArgv } from '../output/text-render.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import {
    codexConfigFormat,
    createJsonConfigFormat,
    MCP_SERVER_NAME,
    type HostConfigEntry,
    type HostConfigFormat,
} from './host-config-formats.ts';

/**
 * Registers the Modem MCP server in a coding agent's own configuration.
 *
 * Only the server's URL is ever written. The host signs in to Modem itself with the MCP server's OAuth
 * flow, so no token or API key is copied into a file another program owns. An edit changes the one entry in
 * the file's text (`host-config-formats.ts`) and replaces the file atomically, keeping its mode; a file this
 * CLI cannot parse, an entry it did not write, or a file that changed meanwhile is refused and left untouched.
 * `uninstall` removes exactly what `install` adds, and deletes the file when nothing else is left in it
 * (`{"mcpServers": {}}`, or an empty `config.toml`), so a file `install` created does not outlive it.
 *
 * Claude Code's user scope is the one place no file is written: that configuration lives in `.claude.json`
 * beside session state Claude rewrites while running. The file is read (never written) to learn the state,
 * every change goes through Claude's own `claude mcp add` and `claude mcp remove`, and the file is read
 * again afterwards so a change is reported only once the file shows it. When the `claude` binary is not on
 * PATH, the file cannot be understood, or `print` is asked for, the exact command is returned for the
 * person to run instead.
 */

/** Largest host configuration file this CLI will read and rewrite. */
const MAX_HOST_CONFIG_BYTES = 1024 * 1024;
/**
 * Largest Claude Code user configuration this CLI will read. That file also holds per-project history and
 * grows with use (hundreds of kilobytes is ordinary), and it is only ever read here, so the bound is generous.
 */
const MAX_CLAUDE_CONFIG_BYTES = 64 * 1024 * 1024;

export const mcpHosts = ['claude', 'cursor', 'codex'] as const;
/** A coding agent whose MCP configuration this CLI knows how to edit. */
export type McpHost = (typeof mcpHosts)[number];
/** Whether the registration is for this project's directory or for the person everywhere. */
export type McpInstallScope = 'project' | 'user';

/** The scopes a host can be registered at: every host has user scope, and this CLI installs Codex's entry nowhere else. */
export function listMcpHostScopes(host: McpHost): readonly McpInstallScope[] {
    return host === 'codex' ? ['user'] : ['project', 'user'];
}

/**
 * The state of the Modem entry in one host configuration. `incomplete` is an entry with our URL that the host
 * does not load because a key is missing; `install` repairs it. `manual` means this CLI ran nothing and the person
 * runs `manual_argv`. `unconfirmed` means the host's own CLI reported success but its configuration file does
 * not show the change; `manual_argv` is then the command that checks it.
 */
export type McpHostEntryState =
    | 'installed'
    | 'absent'
    | 'different_url'
    | 'incomplete'
    | 'conflict'
    | 'unreadable'
    | 'manual'
    | 'unconfirmed';

/** What install, uninstall or status found or did for one host and scope. */
export interface McpHostReport {
    readonly host: McpHost;
    readonly scope: McpInstallScope;
    readonly state: McpHostEntryState;
    /** The configuration file this CLI read, and for every target but Claude Code user scope also writes. */
    readonly path?: string;
    readonly url: string;
    /** True when this invocation changed the file. */
    readonly changed: boolean;
    /** The command to run in the host's own CLI: the change itself (`manual`) or the check (`unconfirmed`). */
    readonly manual_argv?: readonly string[];
    /** Every command this CLI ran in the host's own CLI to make the change, in order. */
    readonly ran_argv?: readonly (readonly string[])[];
    readonly note?: string;
}

/** Where a host keeps its MCP servers, in which format, and who writes the file. */
interface FileTarget {
    readonly kind: 'file';
    readonly path: string;
    readonly format: HostConfigFormat;
    /** At project scope the file comes from a repository, so its directory must not be a link out of it. */
    readonly scope: McpInstallScope;
}
interface ClaudeTarget {
    readonly kind: 'claude_cli';
    readonly path: string;
    readonly format: HostConfigFormat;
}
type HostTarget = FileTarget | ClaudeTarget;

/** How install, uninstall and status treat a host that is driven through its own CLI. */
export interface McpHostOptions {
    /** Return the command for the person to run instead of running the host's CLI. Reading state is unaffected. */
    readonly print?: boolean;
}

const HOST_AUTH_NOTE = 'No credential was written: the host signs in to Modem itself the first time it uses the server.';
const INCOMPLETE_NOTE = 'The entry has no "type", so Claude Code does not load it. Installing again adds it.';

const claudeConfigFormat = createJsonConfigFormat({ typed: true });
const cursorConfigFormat = createJsonConfigFormat({ typed: false });

/** Reports the Modem entry's state for one host and scope without changing anything. */
export async function inspectMcpHost(io: CliIo, host: McpHost, scope: McpInstallScope, url: URL): Promise<McpHostReport> {
    const target = resolveHostTarget(io, host, scope);
    const base = { host, scope, url: url.toString(), changed: false, path: target.path };
    const { entry } = await readHostConfig(io, target);
    if (entry.state === 'unreadable') {
        // A file this CLI cannot understand is never guessed at: the person asks Claude Code itself.
        if (target.kind === 'claude_cli') return { ...base, state: 'manual', manual_argv: CLAUDE_GET_ARGV, note: CLAUDE_UNREADABLE_NOTE };
        return { ...base, state: 'unreadable', note: `The configuration file ${entry.reason}.` };
    }
    const state = compareEntry(entry, url);
    return state === 'incomplete' ? { ...base, state, note: INCOMPLETE_NOTE } : { ...base, state };
}

/** Adds (or repoints, or repairs) the Modem entry. Refuses a file it cannot parse or an entry it did not write. */
export function installMcpHost(
    io: CliIo,
    host: McpHost,
    scope: McpInstallScope,
    url: URL,
    options: McpHostOptions = {},
): Promise<McpHostReport> {
    return changeMcpHost(io, { host, scope, url, action: 'install' }, options);
}

/** Removes the Modem entry this CLI wrote; an entry in any other form is refused and left in place. */
export function uninstallMcpHost(
    io: CliIo,
    host: McpHost,
    scope: McpInstallScope,
    url: URL,
    options: McpHostOptions = {},
): Promise<McpHostReport> {
    return changeMcpHost(io, { host, scope, url, action: 'uninstall' }, options);
}

interface HostChange {
    readonly host: McpHost;
    readonly scope: McpInstallScope;
    readonly url: URL;
    readonly action: 'install' | 'uninstall';
}

async function changeMcpHost(io: CliIo, change: HostChange, options: McpHostOptions): Promise<McpHostReport> {
    const { host, scope, url, action } = change;
    const target = resolveHostTarget(io, host, scope);
    if (target.kind === 'claude_cli') return changeClaudeUserScope(io, target, url, action, options);
    if (options.print === true) {
        throw new CliExit('--print is only for --host claude --scope user, the one registration made by running a command', 3, {
            code: 'CLI_MCP_HOST_PRINT_UNSUPPORTED',
        });
    }

    const { file, entry } = await readHostConfig(io, target);
    if (entry.state === 'unreadable') {
        throw new CliExit(`The host configuration ${entry.reason}, and was not changed: ${target.path}`, 3, {
            code: 'CLI_MCP_HOST_CONFIG_UNREADABLE',
            safeDetails: { path: target.path },
        });
    }
    if (entry.state === 'conflict') {
        throw createConflictError(
            `A "${MCP_SERVER_NAME}" MCP server this CLI did not write is already configured and was not changed`,
            target.path,
        );
    }
    const done = {
        host,
        scope,
        url: url.toString(),
        path: target.path,
        ...(action === 'install' ? ({ state: 'installed', note: HOST_AUTH_NOTE } as const) : ({ state: 'absent' } as const)),
    };
    if (action === 'uninstall' && entry.state === 'absent') return { ...done, changed: false };
    const text = file.kind === 'text' ? file.text : '';
    const edited = target.format.edit(text, action === 'install' ? url.toString() : undefined);
    if (edited === undefined) {
        throw new CliExit(
            `The host configuration is written in a form this CLI cannot edit without changing the rest of it, and was not changed: ${target.path}`,
            3,
            { code: 'CLI_MCP_HOST_CONFIG_UNSUPPORTED', safeDetails: { path: target.path } },
        );
    }
    if (edited === text) return { ...done, changed: false };
    await replaceHostFile(io, target, file, action === 'uninstall' && target.format.isEmpty(edited) ? undefined : edited);
    return { ...done, changed: true };
}

const CLAUDE_BINARY = 'claude';
const CLAUDE_GET_ARGV = [CLAUDE_BINARY, 'mcp', 'get', MCP_SERVER_NAME] as const;
const CLAUDE_REMOVE_ARGV = [CLAUDE_BINARY, 'mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME] as const;
const createClaudeAddArgv = (url: string): readonly string[] => [
    CLAUDE_BINARY,
    'mcp',
    'add',
    '--transport',
    'http',
    '--scope',
    'user',
    MCP_SERVER_NAME,
    url,
];
/** `claude mcp add` and `remove` only edit a file; this is far more than either needs. */
const CLAUDE_COMMAND_TIMEOUT_MS = 30_000;
const CLAUDE_OUTPUT_LIMIT_BYTES = 64 * 1024;
const CLAUDE_UNREADABLE_NOTE =
    "Claude Code's configuration file could not be read as expected, so nothing was changed. Run this command to see or change the registration yourself.";
const CLAUDE_PRINT_NOTE = 'Nothing was run. Run this command yourself, or use --scope project to write .mcp.json here.';
const CLAUDE_MISSING_NOTE =
    'The `claude` command was not found on PATH, so nothing was changed. Run this command where Claude Code is installed, or use --scope project to write .mcp.json here.';

/**
 * Installs or uninstalls at Claude Code user scope through `claude mcp add` and `claude mcp remove`.
 *
 * The file decides what to do and whether it was done: it is read first, a command runs only when the state
 * calls for one, and the file is read again afterwards. A change the file does not confirm is reported as
 * `unconfirmed` with the command that checks it, never as done.
 */
async function changeClaudeUserScope(
    io: CliIo,
    target: ClaudeTarget,
    url: URL,
    action: 'install' | 'uninstall',
    options: McpHostOptions,
): Promise<McpHostReport> {
    const base = { host: 'claude', scope: 'user', url: url.toString(), path: target.path } as const;
    const addArgv = createClaudeAddArgv(url.toString());
    const actionArgv = action === 'install' ? addArgv : CLAUDE_REMOVE_ARGV;
    const wanted = action === 'install' ? 'installed' : 'absent';
    const note = action === 'install' ? { note: HOST_AUTH_NOTE } : {};
    const manual = (reason: string): McpHostReport => ({
        ...base,
        state: 'manual',
        changed: false,
        manual_argv: actionArgv,
        note: reason,
    });
    if (options.print === true) return manual(CLAUDE_PRINT_NOTE);

    const { entry: before } = await readHostConfig(io, target);
    if (before.state === 'unreadable') return manual(CLAUDE_UNREADABLE_NOTE);
    if (before.state === 'conflict') {
        throw createConflictError(
            `A "${MCP_SERVER_NAME}" MCP server this CLI did not add is already configured in Claude Code and was not changed`,
            target.path,
        );
    }
    if (compareEntry(before, url) === wanted) return { ...base, state: wanted, changed: false, ...note };

    // Claude refuses to add over an existing name, so an entry that needs replacing is removed first.
    const commands = action === 'install' && before.state === 'present' ? [CLAUDE_REMOVE_ARGV, addArgv] : [actionArgv];
    const ran: (readonly string[])[] = [];
    for (const argv of commands) {
        const result = await io.runCommand(CLAUDE_BINARY, argv.slice(1), {
            timeoutMs: CLAUDE_COMMAND_TIMEOUT_MS,
            maximumOutputBytes: CLAUDE_OUTPUT_LIMIT_BYTES,
        });
        if (result.termination === 'spawn_error' && ran.length === 0) return manual(CLAUDE_MISSING_NOTE);
        ran.push(argv);
        if (result.code === 0) continue;
        const removed = ran.length > 1 && before.state === 'present' && (await readHostConfig(io, target)).entry.state === 'absent';
        throw createClaudeCommandError(ran, result.stderr || result.stdout, removed ? before.url : undefined);
    }

    const { entry: after } = await readHostConfig(io, target);
    if (after.state !== 'unreadable' && compareEntry(after, url) === wanted) {
        return { ...base, state: wanted, changed: true, ran_argv: ran, ...note };
    }
    return {
        ...base,
        state: 'unconfirmed',
        changed: false,
        ran_argv: ran,
        manual_argv: CLAUDE_GET_ARGV,
        note: `Claude Code reported success, but ${target.path} does not show the change. Check with this command.`,
    };
}

/** Reports a failed `claude` command; `removedUrl` is the entry an earlier command in the same change took away. */
function createClaudeCommandError(ran: readonly (readonly string[])[], output: string, removedUrl: string | undefined): CliExit {
    const argv = ran.at(-1) ?? [];
    const excerpt = renderTerminalSafeText(output.trim()).slice(0, 500);
    const failure = `Claude Code did not complete \`${renderArgv(argv)}\`${excerpt === '' ? '' : `: ${excerpt}`}`;
    const restoreArgv = removedUrl === undefined ? undefined : createClaudeAddArgv(removedUrl);
    const message =
        restoreArgv === undefined
            ? failure
            : `${failure}. The previous entry was removed; to restore it, run \`${renderArgv(restoreArgv)}\``;
    return new CliExit(message, 1, {
        code: 'CLI_MCP_HOST_COMMAND_FAILED',
        safeDetails: { argv, ran_argv: ran, ...(restoreArgv === undefined ? {} : { restore_argv: restoreArgv }) },
    });
}

function createConflictError(message: string, filePath: string): CliExit {
    return new CliExit(`${message}: ${filePath}`, 3, { code: 'CLI_MCP_HOST_CONFIG_CONFLICT', safeDetails: { path: filePath } });
}

/** Names an entry's state relative to the URL this CLI registers. */
function compareEntry(
    entry: Exclude<HostConfigEntry, { state: 'unreadable' }>,
    url: URL,
): 'installed' | 'absent' | 'different_url' | 'incomplete' | 'conflict' {
    if (entry.state !== 'present') return entry.state;
    if (entry.url !== url.toString()) return 'different_url';
    return entry.complete ? 'installed' : 'incomplete';
}

function resolveHostTarget(io: CliIo, host: McpHost, scope: McpInstallScope): HostTarget {
    if (!listMcpHostScopes(host).includes(scope)) {
        throw new CliExit('This CLI installs the Codex entry at user scope only; use --scope user', 3, {
            code: 'CLI_MCP_HOST_SCOPE_UNSUPPORTED',
        });
    }
    if (scope === 'project') {
        if (host === 'claude') return { kind: 'file', scope, path: path.join(io.cwd(), '.mcp.json'), format: claudeConfigFormat };
        return { kind: 'file', scope, path: path.join(io.cwd(), '.cursor', 'mcp.json'), format: cursorConfigFormat };
    }
    // Each tool's own variable for moving its configuration; Cursor has none.
    const relocated = { claude: io.env.CLAUDE_CONFIG_DIR, codex: io.env.CODEX_HOME, cursor: undefined }[host]?.trim();
    const directory = relocated
        ? path.resolve(io.cwd(), relocated)
        : path.join(
              requireHomeDirectory(io, 'A home directory is required to find a user-scoped host configuration; set HOME'),
              { claude: '', codex: '.codex', cursor: '.cursor' }[host],
          );
    switch (host) {
        case 'claude':
            return { kind: 'claude_cli', path: path.join(directory, '.claude.json'), format: claudeConfigFormat };
        case 'cursor':
            return { kind: 'file', scope, path: path.join(directory, 'mcp.json'), format: cursorConfigFormat };
        case 'codex':
            return { kind: 'file', scope, path: path.join(directory, 'config.toml'), format: codexConfigFormat };
    }
}

/** A host file as found on disk; `unreadable` is anything but a plain text file this process can read. */
type HostFile =
    | { readonly kind: 'missing' }
    | { readonly kind: 'unreadable'; readonly reason: string }
    | { readonly kind: 'text'; readonly text: string; readonly mode?: number };

const errorCodeSchema = z.object({ code: z.string() });

/**
 * Reads a host's file and what it says about the Modem server. For Claude Code that is the top-level
 * `mcpServers`: servers it holds for one project live under `projects` in the same file and are not looked at,
 * so a local-scope `modem` neither hides nor stands in for the user-scope one.
 */
async function readHostConfig(io: CliIo, target: HostTarget): Promise<{ readonly file: HostFile; readonly entry: HostConfigEntry }> {
    const file = await readHostFile(io, target);
    switch (file.kind) {
        case 'missing':
            return { file, entry: { state: 'absent' } };
        case 'unreadable':
            return { file, entry: { state: 'unreadable', reason: file.reason } };
        case 'text':
            return { file, entry: target.format.inspect(file.text) };
    }
}

async function readHostFile(io: CliIo, target: HostTarget): Promise<HostFile> {
    try {
        if (target.kind === 'file' && target.scope === 'project') {
            const directory = path.dirname(target.path);
            if (directory !== io.cwd() && (await io.inspectPath(directory)).kind === 'symlink') {
                return { kind: 'unreadable', reason: `is in ${directory}, which is a symbolic link` };
            }
        }
        const state = await io.inspectPath(target.path);
        if (state.kind === 'missing') return { kind: 'missing' };
        if (state.kind === 'directory') return { kind: 'unreadable', reason: 'is a directory' };
        if (state.kind === 'symlink') {
            // Replacing a link would detach it from its target, and writing through it is never done.
            const linked = path.resolve(path.dirname(target.path), state.target);
            const exists = await io.inspectPath(linked).then(
                (found) => found.kind !== 'missing',
                () => false,
            );
            return { kind: 'unreadable', reason: `is a symbolic link to ${linked}, which ${exists ? 'exists' : 'does not exist'}` };
        }
        const maxBytes = target.kind === 'claude_cli' ? MAX_CLAUDE_CONFIG_BYTES : MAX_HOST_CONFIG_BYTES;
        const text = await io.readFile(target.path, { maxBytes });
        // Decoding puts U+FFFD where bytes were not UTF-8, and writing the text back would replace those bytes.
        if (target.kind === 'file' && text.includes('\uFFFD')) return { kind: 'unreadable', reason: 'is not valid UTF-8' };
        return { kind: 'text', text, mode: state.mode };
    } catch (cause) {
        return { kind: 'unreadable', reason: `could not be read (${errorCodeSchema.safeParse(cause).data?.code ?? 'unknown error'})` };
    }
}

/**
 * Replaces the file with `contents`, or deletes it when undefined, only if it still is what was read.
 *
 * The new text goes to a file created under an unpredictable name beside the target, never through a link,
 * and is renamed over it, so the host never reads a half-written configuration.
 */
async function replaceHostFile(io: CliIo, target: FileTarget, original: HostFile, contents: string | undefined): Promise<void> {
    const temporaryPath = `${target.path}.tmp-${randomUUID()}`;
    try {
        if (contents === undefined) {
            await assertHostFileUnchanged(io, target, original);
            await io.removeFile(target.path);
            return;
        }
        await io.mkdir(path.dirname(target.path));
        const newFileMode = target.scope === 'user' ? 0o600 : undefined;
        const mode = original.kind === 'text' ? original.mode : newFileMode;
        if (!(await io.createExclusiveFile(temporaryPath, contents, { mode }))) throw new Error(`Temporary path exists: ${temporaryPath}`);
        await assertHostFileUnchanged(io, target, original);
        await io.renameFile(temporaryPath, target.path);
    } catch (cause) {
        await io.removeFile(temporaryPath).catch(() => undefined);
        if (cause instanceof CliExit) throw cause;
        throw new CliExit(`The host configuration could not be ${contents === undefined ? 'removed' : 'written'}: ${target.path}`, 1, {
            code: 'CLI_MCP_HOST_CONFIG_WRITE_FAILED',
            cause,
        });
    }
}

async function assertHostFileUnchanged(io: CliIo, target: FileTarget, original: HostFile): Promise<void> {
    const current = await readHostFile(io, target);
    const same = current.kind === 'text' && original.kind === 'text' ? current.text === original.text : current.kind === original.kind;
    if (same) return;
    throw new CliExit(`The host configuration changed while it was being edited, and was left as it is now: ${target.path}`, 1, {
        code: 'CLI_MCP_HOST_CONFIG_CHANGED',
        retryable: true,
        safeDetails: { path: target.path },
    });
}
