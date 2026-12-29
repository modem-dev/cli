import type { CliIo, CliKey, CliStyledLine, CliTerminal } from '../core/cli-io.ts';
import { chooseMarks } from './marks.ts';
import { accent, bold, dim, plain } from './styled-text.ts';
import { measureDisplayWidth } from './text-render.ts';

/** One row of a checklist. */
export interface ChecklistItem {
    /** What the caller gets back, and a name a person can type where the list cannot be drawn. */
    readonly value: string;
    readonly label: string;
    /** A few words beside the label, such as where it was found. */
    readonly note?: string;
    /** Ticked when the list opens, so Enter alone takes it. */
    readonly suggested?: boolean;
    /** Already in place: shown as done, and cannot be picked. */
    readonly done?: boolean;
}

/** A question answered by ticking rows. */
export interface ChecklistRequest {
    /** The heading the rows complete: "Connect", "Install the skill for". */
    readonly title: string;
    /** What Enter does to the ticked rows, as one verb for the hint: "connect". */
    readonly action: string;
    readonly items: readonly ChecklistItem[];
}

/** A list this long can be narrowed by typing; in a shorter one `y` and `n` answer it instead. */
const FILTER_FROM_ITEMS = 9;
/** Most rows shown at once; a longer list scrolls. */
const MOST_ROWS = 12;
/** Rows a frame holds besides the list: the heading, the two scroll marks and the hint. */
const FRAME_CHROME_ROWS = 4;

/**
 * Asks which rows to act on and resolves to their values, in list order.
 *
 * On a terminal the rows are a list moved through with the arrow keys, ticked with space and confirmed with
 * Enter, so that Enter alone takes what was suggested. Anywhere else the same list is printed with numbers and
 * answered on one line. Nothing is picked when the person skips, or when input ends before an answer: only an
 * answer a person gave ever picks a row.
 */
export async function askChecklist(io: CliIo, request: ChecklistRequest): Promise<readonly string[]> {
    if (request.items.every((item) => item.done === true)) return [];
    return io.terminal === undefined ? askOnOneLine(io, request) : askWithKeys(io.terminal, io.platform, request);
}

async function askWithKeys(terminal: CliTerminal, platform: NodeJS.Platform, request: ChecklistRequest): Promise<readonly string[]> {
    const { items } = request;
    const marks = chooseMarks(platform);
    const canFilter = items.length >= FILTER_FROM_ITEMS;
    const labelWidth = Math.max(...items.map((item) => measureDisplayWidth(item.label)));
    const picked = new Set(items.filter((item) => item.suggested === true && item.done !== true).map((item) => item.value));
    let filter = '';
    let cursor = 0;
    let firstRow = 0;

    const render = (): CliStyledLine[] => {
        const rows = items.filter((item) => matchesFilter(item, filter));
        const choices = rows.filter((item) => item.done !== true);
        const current = choices[cursor];
        const capacity = Math.max(3, Math.min(MOST_ROWS, terminal.rows - 1 - FRAME_CHROME_ROWS));
        const currentRow = current === undefined ? 0 : rows.indexOf(current);
        // The window follows the cursor, and never leaves empty rows below a list that could fill them.
        firstRow = Math.max(0, Math.min(firstRow, currentRow, rows.length - capacity));
        if (currentRow >= firstRow + capacity) firstRow = currentRow - capacity + 1;
        const shown = rows.slice(firstRow, firstRow + capacity);
        const below = rows.length - firstRow - shown.length;

        const lines: CliStyledLine[] = [[bold(request.title), ...(filter === '' ? [] : [plain('  '), accent(`/${filter}`)])]];
        if (rows.length > capacity) lines.push([dim(firstRow === 0 ? '' : `  ↑ ${firstRow} more`)]);
        for (const item of shown) {
            // Padded only to line up the notes: a row without one ends at its label.
            const label = item.note === undefined ? item.label : item.label + ' '.repeat(labelWidth - measureDisplayWidth(item.label));
            const note = item.note === undefined ? [] : [dim(`  ${item.note}`)];
            if (item.done === true) lines.push([plain('  '), accent(marks.done), dim(` ${label}`), ...note]);
            else {
                const mark = picked.has(item.value) ? accent(marks.picked) : dim(marks.open);
                const isCurrent = item === current;
                lines.push([
                    isCurrent ? accent(`${marks.pointer} `) : plain('  '),
                    mark,
                    isCurrent ? bold(` ${label}`) : plain(` ${label}`),
                    ...note,
                ]);
            }
        }
        if (rows.length === 0) lines.push([dim('  nothing matches')]);
        if (rows.length > capacity) lines.push([dim(below === 0 ? '' : `  ↓ ${below} more`)]);
        const enter = picked.size === 0 ? 'continue' : `${request.action} ${picked.size}`;
        lines.push([dim(`↑↓ move · space pick · enter ${enter} · esc skip${canFilter ? ' · type to filter' : ''}`)]);
        return lines;
    };

    /** Applies one key; true once the question is answered. Input that ends has answered nothing. */
    const press = (key: CliKey | undefined): boolean => {
        const choices = items.filter((item) => item.done !== true && matchesFilter(item, filter));
        const move = (by: number): void => {
            if (choices.length > 0) cursor = (cursor + by + choices.length) % choices.length;
        };
        const current = choices[cursor];
        switch (key?.kind) {
            case undefined:
                picked.clear();
                return true;
            case 'enter':
                return true;
            case 'up':
                move(-1);
                return false;
            case 'down':
                move(1);
                return false;
            case 'space':
                if (current === undefined) return false;
                if (!picked.delete(current.value)) picked.add(current.value);
                // The filter found the row and has done its work: the next letters look for another.
                filter = '';
                cursor = items.filter((item) => item.done !== true).indexOf(current);
                return false;
            case 'backspace':
                filter = Array.from(filter).slice(0, -1).join('');
                cursor = 0;
                return false;
            case 'escape':
                if (filter === '') {
                    picked.clear();
                    return true;
                }
                filter = '';
                cursor = 0;
                return false;
            case 'text':
                if (canFilter) {
                    filter += key.text;
                    cursor = 0;
                    return false;
                }
                // A short list reads as a yes-or-no question, so it takes that answer too.
                if (!/^[yn]$/iu.test(key.text)) return false;
                if (key.text.toLowerCase() === 'n') picked.clear();
                return true;
        }
    };

    const frame = terminal.openFrame();
    try {
        do frame.draw(render());
        while (!press(await frame.readKey()));
        const chosen = items.filter((item) => picked.has(item.value));
        frame.draw([[dim(`${request.title}: `), plain(chosen.length === 0 ? 'none' : chosen.map((item) => item.label).join(', '))]]);
        return chosen.map((item) => item.value);
    } finally {
        frame.close();
    }
}

/** True when the filter's letters and digits appear together in the row's label or value. */
function matchesFilter(item: ChecklistItem, filter: string): boolean {
    const fold = (text: string): string => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, '');
    const wanted = fold(filter);
    return fold(item.label).includes(wanted) || fold(item.value).includes(wanted);
}

async function askOnOneLine(io: CliIo, request: ChecklistRequest): Promise<readonly string[]> {
    const choices = request.items.filter((item) => item.done !== true);
    const suggested = choices.filter((item) => item.suggested === true);
    const labelWidth = Math.max(...request.items.map((item) => measureDisplayWidth(item.label)));
    const numberWidth = String(choices.length).length;
    const marks = chooseMarks(io.platform);
    const rows = request.items.map((item) => {
        const number = choices.indexOf(item) + 1;
        const mark = item.done === true ? marks.done : item.suggested === true ? marks.picked : marks.open;
        const label = item.label + ' '.repeat(labelWidth - measureDisplayWidth(item.label));
        const note = item.note === undefined ? '' : `  ${item.note}`;
        return `  ${mark} ${(number === 0 ? '' : String(number)).padStart(numberWidth)}  ${label}${note}`.trimEnd();
    });
    io.writeStderr(`${request.title}:\n${rows.join('\n')}\n`);
    const question =
        suggested.length === 0
            ? 'Numbers or names to pick, or Enter for none: '
            : `Enter takes the ones marked ${marks.picked}. Or numbers or names to pick, or n for none: `;
    while (true) {
        const answer = (await io.promptLine(question))?.trim().toLowerCase();
        if (answer === undefined || answer === 'n' || answer === 'no' || answer === 'none') return [];
        if (answer === '' || answer === 'y' || answer === 'yes') return suggested.map((item) => item.value);
        const named = answer.split(/[\s,]+/u).map((word) => {
            const byNumber = /^\d+$/u.test(word) ? choices[Number(word) - 1] : undefined;
            return byNumber ?? choices.find((item) => item.value.toLowerCase() === word);
        });
        const chosen = choices.filter((item) => named.includes(item));
        if (!named.includes(undefined)) return chosen.map((item) => item.value);
        io.writeStderr('That is not one of the choices listed.\n');
    }
}
