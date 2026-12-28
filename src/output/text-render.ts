import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import type { CliFailureEnvelope, CliProtocolObject, CliProtocolValue } from './cli-output.ts';

/** Most columns a generic table shows; wider records fall back to one block per record. */
const MAX_TABLE_COLUMNS = 6;
/** Longest cell a generic table prints before truncating with an ellipsis. */
const MAX_TABLE_CELL_LENGTH = 48;
const INDENT = '  ';

/** One column of a text table: the record field it reads and the heading it prints. */
export interface TextTableColumn {
    readonly field: string;
    readonly heading: string;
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

/** Renders records as an aligned table with a heading row; cells are truncated, never wrapped. */
export function renderTextTable(rows: readonly CliProtocolObject[], columns: readonly TextTableColumn[]): string {
    const cells = rows.map((row) => columns.map((column) => truncateCell(renderScalar(row[column.field]))));
    const widths = columns.map((column, index) => Math.max(column.heading.length, ...cells.map((row) => (row[index] ?? '').length)));
    const renderRow = (row: readonly string[]): string =>
        row
            .map((cell, index) => cell.padEnd(widths[index] ?? 0))
            .join('  ')
            .trimEnd();
    return [renderRow(columns.map((column) => column.heading.toUpperCase())), ...cells.map(renderRow)].join('\n');
}

/**
 * Renders a failure for a person on stderr: the message, its stable code, any field issues, a failed write's
 * outcome and idempotency key, and the one command that recovers from it. The JSON envelope carries the same
 * facts for machines.
 */
export function renderFailureText(envelope: CliFailureEnvelope): string {
    const lines = [`error: ${envelope.error.message}`, `${INDENT}code: ${envelope.error.code}`];
    const fieldIssues = envelope.error.details.field_issues;
    if (isValueList(fieldIssues)) {
        for (const issue of fieldIssues) {
            if (isRecord(issue)) lines.push(`${INDENT}${renderScalar(issue.path)}: ${renderScalar(issue.message)}`);
        }
    }
    const { request_outcome: outcome, idempotency_key: idempotencyKey } = envelope.error.details;
    if (outcome === 'unknown' || outcome === 'applied') lines.push(`${INDENT}outcome: ${outcome}`);
    if (idempotencyKey !== undefined) lines.push(`${INDENT}idempotency key: ${renderTerminalSafeText(renderScalar(idempotencyKey))}`);
    if (envelope.error.retryable) lines.push(`${INDENT}retryable: yes`);
    const nextStep = envelope.next_steps?.[0];
    if (nextStep !== undefined) lines.push(`${INDENT}next: ${renderArgv(nextStep.argv)}`);
    return lines.join('\n');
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
            isRecord(item) || isValueList(item) ? renderValueLines(item, depth) : [`${indent}- ${renderScalar(item)}`],
        );
    }
    if (isRecord(value)) {
        const lines: string[] = [];
        for (const [key, entry] of Object.entries(value)) {
            if (entry === undefined) continue;
            if (isRecord(entry) || (isValueList(entry) && entry.some((item) => isRecord(item) || isValueList(item)))) {
                lines.push(`${indent}${key}:`, ...renderValueLines(entry, depth + 1));
            } else if (isValueList(entry)) {
                lines.push(`${indent}${key}: ${entry.length === 0 ? '(none)' : entry.map(renderScalar).join(', ')}`);
            } else {
                lines.push(`${indent}${key}: ${renderScalar(entry)}`);
            }
        }
        return lines.length === 0 ? [`${indent}(empty)`] : lines;
    }
    return [`${indent}${renderScalar(value)}`];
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

function truncateCell(text: string): string {
    const singleLine = text.replaceAll(/\s+/gu, ' ');
    return singleLine.length > MAX_TABLE_CELL_LENGTH ? `${singleLine.slice(0, MAX_TABLE_CELL_LENGTH - 1)}…` : singleLine;
}

function isValueList(value: CliProtocolValue | undefined): value is readonly CliProtocolValue[] {
    return Array.isArray(value);
}

function isRecord(value: CliProtocolValue | undefined): value is CliProtocolObject {
    return value !== null && value !== undefined && !Array.isArray(value) && Object(value) === value;
}
