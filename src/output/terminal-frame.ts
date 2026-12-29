import type { CliStyledLine, CliStyledSpan, CliTextStyle } from '../core/cli-io.ts';
import { measureDisplayWidth, truncateToWidth } from './text-render.ts';

const CONTROL = '\u001b[';
const RESET = `${CONTROL}0m`;
/** `accent` is the teal of the Modem palette, as the nearest of the 256 colors current terminals share. */
const STYLE_CODES = { bold: '1', dim: '2', accent: '38;5;36' } satisfies Record<CliTextStyle, string>;

/** Hides the cursor while a frame is redrawn, and shows it again when the frame is closed. */
export const HIDE_CURSOR = `${CONTROL}?25l`;
export const SHOW_CURSOR = `${CONTROL}?25h`;

/** What the terminal can show right now. */
export interface TerminalRenderOptions {
    readonly columns: number;
    readonly rows: number;
    /** False keeps bold and dim but leaves the accent color out. */
    readonly color: boolean;
}

/** Renders lines that stay on screen, each ended by a line feed. */
export function renderStyledLines(lines: readonly CliStyledLine[], color: boolean): string {
    return lines.map((line) => `${line.map((span) => renderSpan(span, color)).join('')}\n`).join('');
}

/**
 * Renders a frame in place of the `drawnRows` rows the same frame took before: up to its first row, erase to the end
 * of the screen, then the new lines.
 *
 * Every line is cut to one column short of the terminal's width and the frame to one row short of its height, so
 * the rows returned are the rows the terminal really used and the next redraw starts where this one did.
 */
export function renderFrame(
    lines: readonly CliStyledLine[],
    drawnRows: number,
    options: TerminalRenderOptions,
): { readonly text: string; readonly rows: number } {
    const fitted = lines.slice(0, Math.max(1, options.rows - 1)).map((line) => fitLine(line, Math.max(1, options.columns - 1)));
    const back = drawnRows === 0 ? '' : `${CONTROL}${drawnRows}A`;
    return { text: `${back}\r${CONTROL}0J${renderStyledLines(fitted, options.color)}`, rows: fitted.length };
}

function renderSpan(span: CliStyledSpan, color: boolean): string {
    if (span.style === undefined || span.text === '' || (span.style === 'accent' && !color)) return span.text;
    return `${CONTROL}${STYLE_CODES[span.style]}m${span.text}${RESET}`;
}

/** Cuts a line to `width` columns, keeping each span's emphasis on what is left of it. */
function fitLine(line: CliStyledLine, width: number): CliStyledLine {
    const fitted: CliStyledSpan[] = [];
    let remaining = width;
    for (const span of line) {
        const spanWidth = measureDisplayWidth(span.text);
        if (spanWidth <= remaining) {
            fitted.push(span);
            remaining -= spanWidth;
            continue;
        }
        if (remaining > 0) fitted.push({ ...span, text: truncateToWidth(span.text, remaining) });
        break;
    }
    return fitted;
}
