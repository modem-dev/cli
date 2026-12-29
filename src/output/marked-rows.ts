import type { Marks } from './marks.ts';
import { foldList } from './text-render.ts';

/** One line of a summary: whether that part is in place, what it is, and what is there. */
export interface MarkedRow {
    readonly state: 'done' | 'open' | 'problem';
    readonly label: string;
    /** One value, or a list folded between its items. */
    readonly value: readonly string[];
}

/** A summary is set as a page this wide, since stdout does not say how wide its reader is. */
const SUMMARY_COLUMNS = 80;

/** Renders rows with their marks, the labels in one column and the values in the next, folded under their own column. */
export function renderMarkedRows(rows: readonly MarkedRow[], marks: Marks): string[] {
    const labelWidth = Math.max(0, ...rows.map((row) => row.label.length));
    const indent = ' '.repeat(2 + marks.open.length + 1 + labelWidth + 2);
    return rows.flatMap((row) => {
        const [first = '', ...rest] = foldList(row.value, SUMMARY_COLUMNS - indent.length);
        return [`  ${marks[row.state]} ${row.label.padEnd(labelWidth)}  ${first}`.trimEnd(), ...rest.map((line) => `${indent}${line}`)];
    });
}
