import path from 'node:path';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { cliProtocolValueSchema, type CliProtocolObject } from '../output/cli-output.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';

/**
 * Registers the Modem MCP server in a coding agent's own configuration.
 *
 * Only the server's URL is ever written. The host signs in to Modem itself with the MCP server's OAuth
 * flow, so no token or API key is copied into a file another program owns. Every edit is parse, change one
 * entry, write atomically; a file this CLI cannot parse, or an entry it did not write, is refused and left
 * untouched. `uninstall` removes exactly what `install` adds, and deletes the file when nothing else is left
 * in it (`{"mcpServers": {}}`, or an empty `config.toml`), so a file `install` created does not outlive it.
 *
 * Claude Code's user scope is the one place no file is written: that configuration lives in `.claude.json`
 * beside session state Claude rewrites while running. The file is read (never written) to learn the state,
 * every change goes through Claude's own `claude mcp add` and `claude mcp remove`, and the file is read
 * again afterwards so a change is reported only once the file shows it. When the `claude` binary is not on
 * PATH, the file cannot be understood, or `print` is asked for, the exact command is returned for the
 * person to run instead.
 */

/** The name the server is registered under in every host. */
export const MCP_SERVER_NAME = 'modem';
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

/** The scopes a host can be registered at: every host has user scope; Codex reads MCP servers from nowhere else. */
export function listMcpHostScopes(host: McpHost): readonly McpInstallScope[] {
    return host === 'codex' ? ['user'] : ['project', 'user'];
}

/**
 * The state of the Modem entry in one host configuration. `manual` means this CLI ran nothing and the person
 * runs `manual_argv`. `unconfirmed` means the host's own CLI reported success but its configuration file does
 * not show the change; `manual_argv` is then the command that checks it.
 */
export type McpHostEntryState = 'installed' | 'absent' | 'different_url' | 'conflict' | 'unreadable' | 'manual' | 'unconfirmed';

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
    /** The command this CLI ran in the host's own CLI to make the change. */
    readonly ran_argv?: readonly string[];
    readonly note?: string;
}

/** Where a host keeps its MCP servers and in which format. */
type HostTarget =
    | { readonly kind: 'json'; readonly path: string; readonly entry: CliProtocolObject }
    | { readonly kind: 'toml'; readonly path: string }
    | {
          readonly kind: 'claude_cli';
          readonly path: string;
          readonly addArgv: readonly string[];
          readonly removeArgv: readonly string[];
      };

/** How install, uninstall and status treat a host that is driven through its own CLI. */
export interface McpHostOptions {
    /** Return the command for the person to run instead of running the host's CLI. Reading state is unaffected. */
    readonly print?: boolean;
}

const jsonObjectSchema = z.record(z.string(), cliProtocolValueSchema);
/** The only entry forms this CLI writes, and therefore the only ones it will overwrite or remove. */
const ownedJsonEntrySchema = z.strictObject({ type: z.literal('http').optional(), url: z.string() });

const TOML_BLOCK_START = '# >>> modem mcp server (managed by `modem mcp install`; remove with `modem mcp uninstall`) >>>';
const TOML_BLOCK_END = '# <<< modem mcp server <<<';
const TOML_BLOCK_PATTERN = new RegExp(`\\n?${escapeRegExp(TOML_BLOCK_START)}[\\s\\S]*?${escapeRegExp(TOML_BLOCK_END)}\\n?`, 'u');
const TOML_FOREIGN_TABLE_PATTERN = /^\s*\[\s*mcp_servers\s*\.\s*(?:modem|"modem"|'modem')\s*(?:\]|\.)/mu;

const HOST_AUTH_NOTE = 'No credential was written: the host signs in to Modem itself the first time it uses the server.';

/** Reports the Modem entry's state for one host and scope without changing anything. */
export async function inspectMcpHost(io: CliIo, host: McpHost, scope: McpInstallScope, url: URL): Promise<McpHostReport> {
    const target = resolveHostTarget(io, host, scope, url);
    const base = { host, scope, url: url.toString(), changed: false };
    if (target.kind === 'claude_cli') {
        const state = await readClaudeUserState(io, target, url);
        // A file this CLI cannot understand is never guessed at: the person asks Claude Code itself.
        if (state === 'unreadable') {
            return { ...base, state: 'manual', path: target.path, manual_argv: CLAUDE_GET_ARGV, note: CLAUDE_UNREADABLE_NOTE };
        }
        return { ...base, state, path: target.path };
    }
    const state = target.kind === 'json' ? (await readJsonTarget(io, target, url)).state : (await readTomlTarget(io, target, url)).state;
    return { ...base, state, path: target.path };
}

/** Adds (or repoints) the Modem entry. Refuses a file it cannot parse or an entry it did not write. */
export async function installMcpHost(
    io: CliIo,
    host: McpHost,
    scope: McpInstallScope,
    url: URL,
    options: McpHostOptions = {},
): Promise<McpHostReport> {
    const target = resolveHostTarget(io, host, scope, url);
    const base = { host, scope, url: url.toString() };
    if (target.kind === 'claude_cli') return changeClaudeUserScope(io, target, url, 'install', options);

    if (target.kind === 'json') {
        const current = await readJsonTarget(io, target, url);
        assertEditable(current.state, target.path);
        if (current.state === 'installed') return { ...base, state: 'installed', changed: false, path: target.path, note: HOST_AUTH_NOTE };
        // `readJsonTarget` already refused a present `mcpServers` that is not an object, so absent is the only other case.
        const servers = jsonObjectSchema.parse(current.document.mcpServers ?? {});
        const document = { ...current.document, mcpServers: { ...servers, [MCP_SERVER_NAME]: target.entry } };
        await writeFileAtomically(io, target.path, `${JSON.stringify(document, null, 2)}\n`);
        return { ...base, state: 'installed', changed: true, path: target.path, note: HOST_AUTH_NOTE };
    }

    const current = await readTomlTarget(io, target, url);
    assertEditable(current.state, target.path);
    if (current.state === 'installed') return { ...base, state: 'installed', changed: false, path: target.path, note: HOST_AUTH_NOTE };
    const withoutBlock = current.text.replace(TOML_BLOCK_PATTERN, '\n').trimEnd();
    const block = `${TOML_BLOCK_START}\n[mcp_servers.${MCP_SERVER_NAME}]\nurl = ${JSON.stringify(url.toString())}\n${TOML_BLOCK_END}\n`;
    await writeFileAtomically(io, target.path, withoutBlock === '' ? block : `${withoutBlock}\n\n${block}`);
    return { ...base, state: 'installed', changed: true, path: target.path, note: HOST_AUTH_NOTE };
}

/** Removes the Modem entry this CLI wrote; an entry in any other form is refused and left in place. */
export async function uninstallMcpHost(
    io: CliIo,
    host: McpHost,
    scope: McpInstallScope,
    url: URL,
    options: McpHostOptions = {},
): Promise<McpHostReport> {
    const target = resolveHostTarget(io, host, scope, url);
    const base = { host, scope, url: url.toString() };
    if (target.kind === 'claude_cli') return changeClaudeUserScope(io, target, url, 'uninstall', options);

    if (target.kind === 'json') {
        const current = await readJsonTarget(io, target, url);
        assertEditable(current.state, target.path);
        if (current.state === 'absent') return { ...base, state: 'absent', changed: false, path: target.path };
        const servers = jsonObjectSchema.parse(current.document.mcpServers);
        const remaining = Object.fromEntries(Object.entries(servers).filter(([name]) => name !== MCP_SERVER_NAME));
        const document = { ...current.document, mcpServers: remaining };
        // A file that would hold nothing but an empty server list is what `install` creates from nothing.
        const onlyEmptyServers = Object.keys(remaining).length === 0 && Object.keys(document).length === 1;
        if (onlyEmptyServers) await removeHostFile(io, target.path);
        else await writeFileAtomically(io, target.path, `${JSON.stringify(document, null, 2)}\n`);
        return { ...base, state: 'absent', changed: true, path: target.path };
    }

    const current = await readTomlTarget(io, target, url);
    assertEditable(current.state, target.path);
    if (current.state === 'absent') return { ...base, state: 'absent', changed: false, path: target.path };
    const remaining = current.text.replace(TOML_BLOCK_PATTERN, '\n').trim();
    // An empty `config.toml` configures nothing, so Codex reads it exactly as it reads no file.
    if (remaining === '') await removeHostFile(io, target.path);
    else await writeFileAtomically(io, target.path, `${remaining}\n`);
    return { ...base, state: 'absent', changed: true, path: target.path };
}

const CLAUDE_BINARY = 'claude';
const CLAUDE_GET_ARGV = [CLAUDE_BINARY, 'mcp', 'get', MCP_SERVER_NAME] as const;
/** `claude mcp add` and `remove` only edit a file; this is far more than either needs. */
const CLAUDE_COMMAND_TIMEOUT_MS = 30_000;
const CLAUDE_OUTPUT_LIMIT_BYTES = 64 * 1024;
const CLAUDE_UNREADABLE_NOTE =
    "Claude Code's configuration file could not be read as expected, so nothing was changed. Run this command to see or change the registration yourself.";
const CLAUDE_PRINT_NOTE = 'Nothing was run. Run this command yourself, or use --scope project to write .mcp.json here.';
const CLAUDE_MISSING_NOTE =
    'The `claude` command was not found on PATH, so nothing was changed. Run this command where Claude Code is installed, or use --scope project to write .mcp.json here.';

type ClaudeTarget = Extract<HostTarget, { kind: 'claude_cli' }>;

/**
 * Reads the user-scoped `modem` server from Claude Code's configuration file: top-level
 * `mcpServers.modem`, stored as `{"type":"http","url":...}`. The ownership rule is the one `.mcp.json` gets:
 * an entry with anything beyond `type` and `url` (headers, a command) is one this CLI did not write, so it is
 * `conflict`. Servers Claude holds for one project live under `projects` in the same file and are not looked
 * at, so a local-scope `modem` neither hides nor stands in for the user-scope one.
 */
async function readClaudeUserState(io: CliIo, target: ClaudeTarget, url: URL): Promise<McpHostEntryState> {
    return (await readJsonTarget(io, { kind: 'json', path: target.path, entry: {} }, url, MAX_CLAUDE_CONFIG_BYTES)).state;
}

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
    const actionArgv = action === 'install' ? target.addArgv : target.removeArgv;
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

    const before = await readClaudeUserState(io, target, url);
    if (before === 'unreadable') return manual(CLAUDE_UNREADABLE_NOTE);
    if (before === 'conflict') {
        throw new CliExit(
            `A "${MCP_SERVER_NAME}" MCP server this CLI did not add is already configured in Claude Code and was not changed: ${target.path}`,
            3,
            { code: 'CLI_MCP_HOST_CONFIG_CONFLICT', safeDetails: { path: target.path } },
        );
    }
    if (before === wanted) return { ...base, state: wanted, changed: false, ...note };

    // Claude refuses to add over an existing name, so an entry pointing at another Modem URL is removed first.
    const commands = action === 'install' && before === 'different_url' ? [target.removeArgv, target.addArgv] : [actionArgv];
    for (const argv of commands) {
        const result = await io.runCommand(CLAUDE_BINARY, argv.slice(1), {
            timeoutMs: CLAUDE_COMMAND_TIMEOUT_MS,
            maximumOutputBytes: CLAUDE_OUTPUT_LIMIT_BYTES,
        });
        if (result.termination === 'spawn_error') return manual(CLAUDE_MISSING_NOTE);
        if (result.code !== 0) throw createClaudeCommandError(argv, result.stderr || result.stdout);
    }

    const after = await readClaudeUserState(io, target, url);
    if (after === wanted) return { ...base, state: wanted, changed: true, ran_argv: actionArgv, ...note };
    return {
        ...base,
        state: 'unconfirmed',
        changed: false,
        ran_argv: actionArgv,
        manual_argv: CLAUDE_GET_ARGV,
        note: `Claude Code reported success, but ${target.path} does not show the change. Check with this command.`,
    };
}

function createClaudeCommandError(argv: readonly string[], output: string): CliExit {
    const excerpt = renderTerminalSafeText(output.trim()).slice(0, 500);
    return new CliExit(`Claude Code did not complete \`${argv.join(' ')}\`${excerpt === '' ? '' : `: ${excerpt}`}`, 1, {
        code: 'CLI_MCP_HOST_COMMAND_FAILED',
        safeDetails: { argv: [...argv] },
    });
}

function assertEditable(state: McpHostEntryState, filePath: string): void {
    if (state === 'unreadable') {
        throw new CliExit(`The host configuration could not be parsed and was not changed: ${filePath}`, 3, {
            code: 'CLI_MCP_HOST_CONFIG_UNREADABLE',
            safeDetails: { path: filePath },
        });
    }
    if (state === 'conflict') {
        throw new CliExit(
            `A "${MCP_SERVER_NAME}" MCP server this CLI did not write is already configured and was not changed: ${filePath}`,
            3,
            {
                code: 'CLI_MCP_HOST_CONFIG_CONFLICT',
                safeDetails: { path: filePath },
            },
        );
    }
}

function resolveHostTarget(io: CliIo, host: McpHost, scope: McpInstallScope, url: URL): HostTarget {
    if (!listMcpHostScopes(host).includes(scope)) {
        throw new CliExit('Codex reads MCP servers only from its user configuration; use --scope user', 3, {
            code: 'CLI_MCP_HOST_SCOPE_UNSUPPORTED',
        });
    }
    if (scope === 'project') {
        if (host === 'claude')
            return { kind: 'json', path: path.join(io.cwd(), '.mcp.json'), entry: { type: 'http', url: url.toString() } };
        return { kind: 'json', path: path.join(io.cwd(), '.cursor', 'mcp.json'), entry: { url: url.toString() } };
    }
    if (host === 'claude') {
        // Claude Code keeps user-scoped servers in `.claude.json` beside its own session state, which it
        // rewrites while running. The file is read for state; every change goes through Claude's own CLI.
        const configDirectory = io.env.CLAUDE_CONFIG_DIR?.trim() || io.env.HOME?.trim();
        if (!configDirectory) {
            throw new CliExit('HOME is required to find the Claude Code user configuration', 3, { code: 'CLI_MCP_HOST_HOME_REQUIRED' });
        }
        return {
            kind: 'claude_cli',
            path: path.join(configDirectory, '.claude.json'),
            addArgv: [CLAUDE_BINARY, 'mcp', 'add', '--transport', 'http', '--scope', 'user', MCP_SERVER_NAME, url.toString()],
            removeArgv: [CLAUDE_BINARY, 'mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME],
        };
    }
    const home = io.env.HOME?.trim();
    if (!home) throw new CliExit('HOME is required to edit a user-scoped host configuration', 3, { code: 'CLI_MCP_HOST_HOME_REQUIRED' });
    if (host === 'cursor') return { kind: 'json', path: path.join(home, '.cursor', 'mcp.json'), entry: { url: url.toString() } };
    return { kind: 'toml', path: path.join(home, '.codex', 'config.toml') };
}

/** Reads a host file as text; undefined when it does not exist, `'unreadable'` when it is not a plain readable file. */
async function readHostFile(io: CliIo, filePath: string, maxBytes: number): Promise<string | undefined | 'unreadable'> {
    const state = await io.inspectPath(filePath);
    if (state.kind === 'missing') return undefined;
    // A link is followed by the atomic rename's replacement, which would silently detach it from its target.
    if (state.kind !== 'other') return 'unreadable';
    try {
        return await io.readFile(filePath, { maxBytes });
    } catch {
        return 'unreadable';
    }
}

async function readJsonTarget(
    io: CliIo,
    target: Extract<HostTarget, { kind: 'json' }>,
    url: URL,
    maxBytes = MAX_HOST_CONFIG_BYTES,
): Promise<{ state: McpHostEntryState; document: CliProtocolObject }> {
    const text = await readHostFile(io, target.path, maxBytes);
    if (text === undefined || (text !== 'unreadable' && text.trim() === '')) return { state: 'absent', document: {} };
    if (text === 'unreadable') return { state: 'unreadable', document: {} };
    let document: CliProtocolObject;
    try {
        document = jsonObjectSchema.parse(JSON.parse(text));
    } catch {
        return { state: 'unreadable', document: {} };
    }
    if (document.mcpServers === undefined) return { state: 'absent', document };
    const servers = jsonObjectSchema.safeParse(document.mcpServers);
    if (!servers.success) return { state: 'unreadable', document };
    const existing = servers.data[MCP_SERVER_NAME];
    if (existing === undefined) return { state: 'absent', document };
    const owned = ownedJsonEntrySchema.safeParse(existing);
    if (!owned.success) return { state: 'conflict', document };
    return { state: owned.data.url === url.toString() ? 'installed' : 'different_url', document };
}

async function readTomlTarget(
    io: CliIo,
    target: Extract<HostTarget, { kind: 'toml' }>,
    url: URL,
): Promise<{ state: McpHostEntryState; text: string }> {
    const text = await readHostFile(io, target.path, MAX_HOST_CONFIG_BYTES);
    if (text === undefined) return { state: 'absent', text: '' };
    if (text === 'unreadable') return { state: 'unreadable', text: '' };
    const block = TOML_BLOCK_PATTERN.exec(text);
    const outsideBlock = text.replace(TOML_BLOCK_PATTERN, '\n');
    // A table of the same name outside the managed block belongs to the person; two would also be invalid TOML.
    if (TOML_FOREIGN_TABLE_PATTERN.test(outsideBlock)) return { state: 'conflict', text };
    if (block === null) return { state: 'absent', text };
    return { state: block[0].includes(`url = ${JSON.stringify(url.toString())}`) ? 'installed' : 'different_url', text };
}

/** Writes beside the target, then renames over it, so the host never reads a half-written configuration. */
async function writeFileAtomically(io: CliIo, filePath: string, contents: string): Promise<void> {
    const temporaryPath = `${filePath}.modem-tmp`;
    try {
        await io.mkdir(path.dirname(filePath));
        await io.writeFile(temporaryPath, contents);
        await io.renameFile(temporaryPath, filePath);
    } catch (cause) {
        await io.removeFile(temporaryPath).catch(() => undefined);
        throw new CliExit(`The host configuration could not be written: ${filePath}`, 1, {
            code: 'CLI_MCP_HOST_CONFIG_WRITE_FAILED',
            cause,
        });
    }
}

/** Deletes a host configuration that `uninstall` left with nothing in it. */
async function removeHostFile(io: CliIo, filePath: string): Promise<void> {
    try {
        await io.removeFile(filePath);
    } catch (cause) {
        throw new CliExit(`The host configuration could not be removed: ${filePath}`, 1, {
            code: 'CLI_MCP_HOST_CONFIG_WRITE_FAILED',
            cause,
        });
    }
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}
