import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import type { CliFailureEnvelope, CliProtocolObject, CliProtocolValue } from './cli-output.ts';

/** Most columns a generic table shows; wider records fall back to one block per record. */
const MAX_TABLE_COLUMNS = 6;
/** Widest cell, in terminal columns, a table prints before truncating with an ellipsis. */
const MAX_TABLE_CELL_WIDTH = 48;
const INDENT = '  ';

/** Marks a continuation line of a value, so text from a server cannot pass for a line this CLI wrote. */
const CONTINUATION = '| ';
/** An argument that stands for a value the caller has to supply, such as `<code>`. */
const PLACEHOLDER_ARGUMENT_PATTERN = /^<[a-z][a-z _-]*>$/iu;
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** Graphemes a terminal draws two columns wide: emoji, and East Asian wide and fullwidth characters. */
const WIDE_GRAPHEME_PATTERN =
    /^(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97C\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}])/u;

/** One column of a text table: the record field it reads and the heading it prints. */
export interface TextTableColumn {
    readonly field: string;
    readonly heading: string;
    /** Print every cell whole however long it is: for a column that holds commands to run. */
    readonly whole?: boolean;
}

/**
 * Renders any JSON value as plain text for a person: scalars as-is, a list of records as a table, and an
 * object as `key: value` lines with nested values indented. Used for every command without its own renderer,
 * so the text format always has something readable to print.
 */
export function renderGenericText(value: CliProtocolValue | undefined): string {
    if (value === undefined || value === null) return '';
    return renderValueLines(value, 0).join('\n');
}

/** Renders records as an aligned table with a heading row; long cells are truncated unless the column is `whole`, never wrapped. */
export function renderTextTable(rows: readonly CliProtocolObject[], columns: readonly TextTableColumn[]): string {
    const cells = rows.map((row) => columns.map((column) => renderCell(row[column.field], column.whole === true)));
    const widths = columns.map((column, index) =>
        Math.max(column.heading.length, ...cells.map((row) => measureDisplayWidth(row[index] ?? ''))),
    );
    const renderRow = (row: readonly string[]): string =>
        row
            .map((cell, index) => cell + ' '.repeat(Math.max(0, (widths[index] ?? 0) - measureDisplayWidth(cell))))
            .join('  ')
            .trimEnd();
    return [renderRow(columns.map((column) => column.heading.toUpperCase())), ...cells.map(renderRow)].join('\n');
}

/**
 * Renders a failure for a person on stderr: the message, its stable code, what the details say to act on (field
 * issues, jq's own error, failed batch rows, a failed write's outcome and idempotency key, how to cancel a run),
 * and the one command that recovers from it. The JSON envelope carries the same facts for machines.
 *
 * Every line after `error:` is indented, and a line feed inside a value continues it behind a `|`.
 */
export function renderFailureText(envelope: CliFailureEnvelope): string {
    const { details } = envelope.error;
    const lines = [...renderField('error', envelope.error.message, ''), ...renderField('code', envelope.error.code, INDENT)];
    if (isValueList(details.field_issues)) {
        for (const issue of details.field_issues) {
            if (isRecord(issue)) lines.push(...renderField(renderScalar(issue.path), renderScalar(issue.message), INDENT));
        }
    }
    if (details.jq_stderr !== undefined) lines.push(...renderField('jq', renderScalar(details.jq_stderr), INDENT));
    if (isRecord(details.batch)) lines.push(...renderFailedBatchRows(details.batch));
    const { request_outcome: outcome, idempotency_key: idempotencyKey } = details;
    if (outcome === 'unknown' || outcome === 'applied') lines.push(`${INDENT}outcome: ${outcome}`);
    if (idempotencyKey !== undefined) lines.push(...renderField('idempotency key', renderScalar(idempotencyKey), INDENT));
    if (envelope.error.retryable) lines.push(`${INDENT}retryable: yes`);
    if (isValueList(details.cancel_argv)) lines.push(`${INDENT}to cancel: ${renderArgv(details.cancel_argv.map(renderScalar))}`);
    const nextStep = envelope.next_steps?.[0];
    if (nextStep !== undefined) lines.push(`${INDENT}${renderNextCommand(nextStep.argv)}`);
    return lines.join('\n');
}

/** Lists every failed row of a batch write by its request position, the value that identifies it, and the server's reason. */
function renderFailedBatchRows(batch: CliProtocolObject): string[] {
    if (!isValueList(batch.results)) return [];
    const identifiers = isRecord(batch.summary) && isValueList(batch.summary.failed_identifiers) ? batch.summary.failed_identifiers : [];
    return batch.results.flatMap((row, index) => {
        if (!isRecord(row) || row.success !== false) return [];
        const identifier = identifiers.filter(isRecord).find((candidate) => candidate.index === index);
        const name = identifier?.field === undefined ? '' : ` (${renderScalar(identifier.field)} ${renderScalar(identifier.value)})`;
        return renderField(
            `failed item ${index}${name}`,
            row.error === undefined ? 'no reason was given' : renderScalar(row.error),
            INDENT,
        );
    });
}

/** Renders the command to run next, labelled `template` when a placeholder argument (`<code>`) has to be replaced first. */
export function renderNextCommand(argv: readonly string[]): string {
    const isTemplate = argv.some((argument) => PLACEHOLDER_ARGUMENT_PATTERN.test(argument));
    return `${isTemplate ? 'template' : 'next'}: ${renderArgv(argv)}`;
}

/** Renders `label: value`, keeping the label on one line and marking each further line of the value. */
function renderField(label: string, value: string, indent: string): string[] {
    const [first = '', ...rest] = value.split(/\r?\n/u);
    return [`${indent}${renderTerminalSafeText(label)}: ${first}`, ...rest.map((line) => `${indent}${INDENT}${CONTINUATION}${line}`)];
}

/** Renders an argument vector as one copyable command line, quoting only arguments that need it. */
export function renderArgv(argv: readonly string[]): string {
    return argv.map((argument) => (/^[\w@%+=:,./-]+$/u.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`)).join(' ');
}

function renderValueLines(value: CliProtocolValue, depth: number): string[] {
    const indent = INDENT.repeat(depth);
    if (isValueList(value)) {
        if (value.length === 0) return [`${indent}(none)`];
        const records = value.filter(isRecord);
        if (records.length === value.length) {
            const columns = chooseTableColumns(records);
            if (columns !== undefined)
                return renderTextTable(records, columns)
                    .split('\n')
                    .map((line) => `${indent}${line}`);
            return records.flatMap((record, index) => [...(index === 0 ? [] : ['']), ...renderValueLines(record, depth)]);
        }
        return value.flatMap((item) =>
            isRecord(item) || isValueList(item) ? renderValueLines(item, depth) : renderListItem(renderScalar(item), indent),
        );
    }
    if (isRecord(value)) {
        const lines: string[] = [];
        for (const [key, entry] of Object.entries(value)) {
            if (entry === undefined) continue;
            if (isRecord(entry) || (isValueList(entry) && entry.some((item) => isRecord(item) || isValueList(item)))) {
                lines.push(`${indent}${renderTerminalSafeText(key)}:`, ...renderValueLines(entry, depth + 1));
            } else if (isValueList(entry)) {
                lines.push(...renderField(key, entry.length === 0 ? '(none)' : entry.map(renderScalar).join(', '), indent));
            } else {
                lines.push(...renderField(key, renderScalar(entry), indent));
            }
        }
        return lines.length === 0 ? [`${indent}(empty)`] : lines;
    }
    return [`${indent}${renderScalar(value)}`];
}

function renderListItem(text: string, indent: string): string[] {
    const [first = '', ...rest] = text.split(/\r?\n/u);
    return [`${indent}- ${first}`, ...rest.map((line) => `${indent}${INDENT}${CONTINUATION}${line}`)];
}

/** Picks table columns when every record is flat enough to read as a row; undefined asks for blocks instead. */
function chooseTableColumns(records: readonly CliProtocolObject[]): readonly TextTableColumn[] | undefined {
    const fields: string[] = [];
    for (const record of records) {
        for (const [key, entry] of Object.entries(record)) {
            if (entry === undefined || fields.includes(key)) continue;
            if (isRecord(entry) || isValueList(entry)) return undefined;
            fields.push(key);
        }
    }
    if (fields.length === 0 || fields.length > MAX_TABLE_COLUMNS) return undefined;
    return fields.map((field) => ({ field, heading: field }));
}

function renderScalar(value: CliProtocolValue | undefined): string {
    if (value === undefined || value === null) return '-';
    if (isRecord(value) || isValueList(value)) return JSON.stringify(value);
    return String(value);
}

/** Renders one table cell on one line, escaped before it is measured so the columns stay aligned as printed. */
function renderCell(value: CliProtocolValue | undefined, whole: boolean): string {
    const text = renderTerminalSafeText(renderScalar(value).replaceAll(/\s+/gu, ' '));
    return whole ? text : truncateToWidth(text, MAX_TABLE_CELL_WIDTH);
}

/** Cuts escaped text to at most `maximumWidth` terminal columns, ending what was cut with an ellipsis. */
export function truncateToWidth(text: string, maximumWidth: number): string {
    if (measureDisplayWidth(text) <= maximumWidth) return text;
    let kept = '';
    let width = 0;
    for (const { segment } of GRAPHEMES.segment(text)) {
        width += measureGraphemeWidth(segment);
        if (width > maximumWidth - 1) break;
        kept += segment;
    }
    return `${kept}…`;
}

/**
 * Joins items with commas into lines no wider than `width`, breaking only between items. The first line can be
 * given less room, for what the caller writes before it.
 */
export function foldList(items: readonly string[], width: number, firstWidth: number = width): string[] {
    const lines: string[] = [];
    let line = '';
    for (const [index, item] of items.entries()) {
        const piece = index === items.length - 1 ? item : `${item},`;
        const longer = line === '' ? piece : `${line} ${piece}`;
        if (line !== '' && measureDisplayWidth(longer) > (lines.length === 0 ? firstWidth : width)) {
            lines.push(line);
            line = piece;
        } else line = longer;
    }
    return [...lines, line];
}

/** Counts the terminal columns a line of escaped text takes. */
export function measureDisplayWidth(text: string): number {
    if (/^[ -~]*$/u.test(text)) return text.length;
    let width = 0;
    for (const { segment } of GRAPHEMES.segment(text)) width += measureGraphemeWidth(segment);
    return width;
}

function measureGraphemeWidth(grapheme: string): number {
    if (WIDE_GRAPHEME_PATTERN.test(grapheme)) return 2;
    return /^\p{M}+$/u.test(grapheme) ? 0 : 1;
}

function isValueList(value: CliProtocolValue | undefined): value is readonly CliProtocolValue[] {
    return Array.isArray(value);
}

function isRecord(value: CliProtocolValue | undefined): value is CliProtocolObject {
    return value !== null && value !== undefined && !Array.isArray(value) && Object(value) === value;
}
