import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, type TomlTable, type TomlValue } from 'smol-toml';
import { z } from 'zod';
import { cliProtocolValueSchema, type CliProtocolObject } from '../output/cli-output.ts';

/**
 * Reads and edits the Modem entry in the text of a coding agent's configuration, as pure functions.
 *
 * The file belongs to another tool and to the person, so an edit is textual: comments, indentation, number
 * spellings and line endings outside the entry stay byte for byte. Finding the place to edit in text can go
 * wrong where parsing cannot, so every edit is checked against the parser before it is returned: the new text
 * must parse to the old document with exactly the entry changed.
 */

/** The name the server is registered under in every host. */
export const MCP_SERVER_NAME = 'modem';

/** What a configuration says about the Modem server. `conflict` is an entry in any form this CLI does not write. */
export type HostConfigEntry =
    | { readonly state: 'absent' }
    | { readonly state: 'conflict' }
    /** `reason` completes the sentence "The file ...". */
    | { readonly state: 'unreadable'; readonly reason: string }
    /** `complete` is false when the host needs a key the entry lacks. */
    | { readonly state: 'present'; readonly url: string; readonly complete: boolean };

/** One host's configuration format. */
export interface HostConfigFormat {
    inspect(text: string): HostConfigEntry;
    /**
     * Returns `text` with the entry set to `url`, or removed when `url` is undefined. Undefined means the text
     * cannot be edited without changing something else. Only for text whose entry is `absent` or `present`.
     */
    edit(text: string, url: string | undefined): string | undefined;
    /** True when the text configures nothing, as when only the entry this CLI added was ever in it. */
    isEmpty(text: string): boolean;
}

function detectLineEnding(text: string): string {
    return text.includes('\r\n') ? '\r\n' : '\n';
}

const jsonObjectSchema = z.record(z.string(), cliProtocolValueSchema);
/** The only entry forms this CLI writes, and therefore the only ones it will overwrite or remove. */
const ownedJsonEntrySchema = z.strictObject({ type: z.literal('http').optional(), url: z.string() });

/** A JSON file with an `mcpServers` object. Claude Code does not load a URL entry without `type`; Cursor needs none. */
export function createJsonConfigFormat(options: { readonly typed: boolean }): HostConfigFormat {
    const inspect = (text: string): HostConfigEntry => {
        if (text.trim() === '') return { state: 'absent' };
        const document = parseJsonObject(text);
        if (document === undefined) return { state: 'unreadable', reason: 'is not a valid JSON object' };
        const servers = jsonObjectSchema.safeParse(document.mcpServers ?? {});
        if (!servers.success) return { state: 'unreadable', reason: 'holds an `mcpServers` that is not an object' };
        const existing = servers.data[MCP_SERVER_NAME];
        if (existing === undefined) return { state: 'absent' };
        const owned = ownedJsonEntrySchema.safeParse(existing);
        if (!owned.success) return { state: 'conflict' };
        return { state: 'present', url: owned.data.url, complete: !options.typed || owned.data.type !== undefined };
    };
    return {
        inspect,
        edit: (text, url) => {
            const entry = url === undefined ? undefined : options.typed ? { type: 'http', url } : { url };
            if (text.trim() === '') return entry && `${JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: entry } }, null, 2)}\n`;
            const document = parseJsonObject(text) ?? {};
            const { [MCP_SERVER_NAME]: _replaced, ...others } = jsonObjectSchema.parse(document.mcpServers ?? {});
            const expected = { ...document, mcpServers: entry === undefined ? others : { ...others, [MCP_SERVER_NAME]: entry } };
            const edited = editJsonText(text, entry);
            return isDeepStrictEqual(parseJsonObject(edited), expected) ? edited : undefined;
        },
        isEmpty: (text) => isDeepStrictEqual(parseJsonObject(text), { mcpServers: {} }),
    };
}

function parseJsonObject(text: string): CliProtocolObject | undefined {
    try {
        return jsonObjectSchema.parse(JSON.parse(text));
    } catch {
        return undefined;
    }
}

/** One `"name": value` in JSON text, by offsets. */
interface JsonMember {
    readonly name: string;
    readonly start: number;
    readonly valueStart: number;
    end: number;
}

/** An object in JSON text: the offsets of its braces and its members in order. */
interface JsonObjectSpan {
    readonly open: number;
    readonly close: number;
    readonly members: readonly JsonMember[];
}

const JSON_TOKEN_PATTERN = /"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/gu;

/** Locates the members of the object that opens at `open`. The text is known to be valid JSON. */
function locateJsonObject(text: string, open: number): JsonObjectSpan {
    const members: JsonMember[] = [];
    let depth = 0;
    let key: { readonly name: string; readonly start: number } | undefined;
    for (const token of text.slice(open).matchAll(JSON_TOKEN_PATTERN)) {
        const [symbol] = token;
        const start = open + token.index;
        const closes = symbol === '}' || symbol === ']';
        if (closes) depth -= 1;
        if (depth === 0 && closes) return { open, close: start, members };
        if (depth === 1 && symbol !== ':' && symbol !== ',') {
            const current = members.at(-1);
            if (closes && current !== undefined) current.end = start + 1;
            else if (key === undefined) key = { name: z.string().parse(JSON.parse(symbol)), start };
            else {
                members.push({ ...key, valueStart: start, end: start + symbol.length });
                key = undefined;
            }
        }
        if (symbol === '{' || symbol === '[') depth += 1;
    }
    return { open, close: text.length, members };
}

function editJsonText(text: string, entry: CliProtocolObject | undefined): string {
    const root = locateJsonObject(text, text.indexOf('{'));
    // The last of repeated names is the one JSON parsers keep.
    const servers = root.members.filter((member) => member.name === 'mcpServers').at(-1);
    if (servers === undefined) {
        return entry === undefined ? text : insertJsonMember(text, root, root, 'mcpServers', { [MCP_SERVER_NAME]: entry });
    }
    const list = locateJsonObject(text, servers.valueStart);
    const index = list.members.map((member) => member.name).lastIndexOf(MCP_SERVER_NAME);
    const existing = list.members[index];
    if (existing === undefined) return entry === undefined ? text : insertJsonMember(text, root, list, MCP_SERVER_NAME, entry);
    if (entry !== undefined) {
        const layout = { unit: detectJsonIndent(text, root), lead: readJsonLead(text, existing.start) };
        return `${text.slice(0, existing.valueStart)}${renderJsonValue(text, entry, layout)}${text.slice(existing.end)}`;
    }
    const previous = list.members[index - 1];
    const next = list.members[index + 1];
    if (previous !== undefined) return text.slice(0, previous.end) + text.slice(existing.end);
    if (next !== undefined) return text.slice(0, existing.start) + text.slice(next.start);
    return text.slice(0, list.open + 1) + text.slice(list.close);
}

/** Adds a member at the end of `target`, laid out like the members already there, or like the file when there are none. */
function insertJsonMember(text: string, root: JsonObjectSpan, target: JsonObjectSpan, name: string, value: CliProtocolObject): string {
    const unit = detectJsonIndent(text, root);
    const last = target.members.at(-1);
    if (last !== undefined) {
        const lead = readJsonLead(text, last.start);
        const member = `${JSON.stringify(name)}:${unit === '' ? '' : ' '}${renderJsonValue(text, value, { unit, lead })}`;
        return `${text.slice(0, last.end)},${lead}${member}${text.slice(last.end)}`;
    }
    const outer =
        unit === '' ? '' : `${detectLineEnding(text)}${/^[ \t]*/u.exec(text.slice(text.lastIndexOf('\n', target.open) + 1))?.[0] ?? ''}`;
    const lead = `${outer}${unit}`;
    const member = `${JSON.stringify(name)}:${unit === '' ? '' : ' '}${renderJsonValue(text, value, { unit, lead })}`;
    return `${text.slice(0, target.open + 1)}${lead}${member}${outer}${text.slice(target.close)}`;
}

/** The file's indentation unit, from its first member; empty when the file is written on one line. */
function detectJsonIndent(text: string, root: JsonObjectSpan): string {
    const first = root.members[0];
    if (first === undefined) return '  ';
    return /\n([ \t]*)$/u.exec(text.slice(0, first.start))?.[1] ?? '';
}

/** The whitespace that sets a member off from the brace or comma before it. */
function readJsonLead(text: string, start: number): string {
    return /\s*$/u.exec(text.slice(0, start))?.[0] ?? '';
}

function renderJsonValue(text: string, value: CliProtocolObject, layout: { readonly unit: string; readonly lead: string }): string {
    const { unit, lead } = layout;
    if (unit === '' || !lead.includes('\n')) return JSON.stringify(value);
    const indent = lead.slice(lead.lastIndexOf('\n') + 1);
    return JSON.stringify(value, null, unit).replaceAll('\n', `${detectLineEnding(text)}${indent}`);
}

const TOML_HEADER = `[mcp_servers.${MCP_SERVER_NAME}]`;
/** The table as this CLI writes it: the header, then `url` on the next line and nothing else. */
const TOML_TABLE_PATTERN =
    /^[ \t]*\[mcp_servers\.modem\][ \t]*\r?\n[ \t]*url[ \t]*=[ \t]*(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')[ \t]*(?:\r?\n|(?![^]))/gmu;
/** Comment lines that may bracket the table. What lies between them is not all this CLI's: Codex adds tables there. */
const TOML_MARKER_PATTERN =
    /^# (?:>>> modem mcp server \(managed by `modem mcp install`; remove with `modem mcp uninstall`\) >>>|<<< modem mcp server <<<)[ \t]*(?:\r?\n|(?![^]))/gmu;

const tomlTableSchema = z.record(z.string(), z.custom<TomlValue>());
const ownedTomlEntrySchema = z.strictObject({ url: z.string() });

/** A parsed `config.toml`, split into the Modem entry and everything else. */
interface TomlDocument {
    readonly entry: TomlValue | undefined;
    readonly rest: TomlTable;
    readonly otherServers: TomlTable;
}

/** Codex's `config.toml`, where the entry is the table `[mcp_servers.modem]`. */
export const codexConfigFormat: HostConfigFormat = {
    inspect: (text) => {
        const document = parseTomlDocument(text);
        if (document === undefined) return { state: 'unreadable', reason: 'is not valid TOML with a table of `mcp_servers`' };
        if (document.entry === undefined) return { state: 'absent' };
        const owned = ownedTomlEntrySchema.safeParse(document.entry);
        if (!owned.success || locateTomlTable(text, document) === undefined) return { state: 'conflict' };
        return { state: 'present', url: owned.data.url, complete: true };
    },
    edit: (originalText, url) => {
        const document = parseTomlDocument(originalText);
        if (document === undefined) return undefined;
        const text = originalText.replace(TOML_MARKER_PATTERN, '');
        const edited = editTomlText(text, locateTomlTable(text, document), url);
        const result = parseTomlDocument(edited);
        const othersKept = isDeepStrictEqual({ ...result, entry: undefined }, { ...document, entry: undefined });
        const entry = ownedTomlEntrySchema.optional().safeParse(result?.entry);
        return othersKept && entry.success && entry.data?.url === url ? edited : undefined;
    },
    isEmpty: (text) => text.trim() === '',
};

function parseTomlDocument(text: string): TomlDocument | undefined {
    try {
        // `asNeeded` keeps integers beyond the safe range exact instead of refusing the file.
        const { mcp_servers: servers = {}, ...rest } = parseToml(text, { integersAsBigInt: 'asNeeded' });
        const { [MCP_SERVER_NAME]: entry, ...otherServers } = tomlTableSchema.parse(servers);
        return { entry, rest, otherServers };
    } catch {
        return undefined;
    }
}

/** Offsets of the table this CLI wrote: the match whose removal takes away the entry and nothing else. */
function locateTomlTable(text: string, document: TomlDocument): { readonly start: number; readonly end: number } | undefined {
    for (const match of text.matchAll(TOML_TABLE_PATTERN)) {
        const start = match.index;
        const end = start + match[0].length;
        const without = parseTomlDocument(text.slice(0, start) + text.slice(end));
        if (isDeepStrictEqual(without, { ...document, entry: undefined })) return { start, end };
    }
    return undefined;
}

function editTomlText(text: string, table: { readonly start: number; readonly end: number } | undefined, url: string | undefined): string {
    const eol = detectLineEnding(text);
    // A URL is ASCII with quotes and backslashes percent-encoded, so its JSON string is also a TOML basic string.
    const contents = `${TOML_HEADER}${eol}url = ${JSON.stringify(url)}`;
    if (table === undefined) {
        if (url === undefined) return text;
        if (text === '') return `${contents}${eol}`;
        // A file that ends without a newline still does afterwards, which is how removal knows to restore it.
        return text.endsWith('\n') ? `${text}${eol}${contents}${eol}` : `${text}${eol}${eol}${contents}`;
    }
    const before = text.slice(0, table.start);
    const after = text.slice(table.end);
    const terminated = text.slice(table.start, table.end).endsWith('\n');
    if (url !== undefined) return `${before}${contents}${terminated ? eol : ''}${after}`;
    // The blank line above the table was added with it.
    return `${terminated ? before.replace(/\n\r?\n$/u, '\n') : before.replace(/(?:\r?\n){1,2}$/u, '')}${after}`;
}
