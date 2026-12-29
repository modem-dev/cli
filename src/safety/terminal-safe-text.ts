import type { CliIo, CliStyledLine, CliTerminal } from '../core/cli-io.ts';

/** Columns between the tab stops a terminal uses by default. */
const TAB_WIDTH = 8;

/** Options for rendering untrusted text without terminal control interpretation. */
export interface TerminalSafeTextOptions {
    /**
     * Keep a multi-line text readable: line feeds stay, CRLF becomes a line feed and tabs become spaces.
     * Every other control remains visible.
     */
    readonly preserveLineFeeds?: boolean;
}

/**
 * Renders untrusted control characters as visible Unicode escapes before writing to a human terminal.
 *
 * Without {@link TerminalSafeTextOptions.preserveLineFeeds} the result is always one line, which is what a
 * server's name or label needs inside a line this CLI composes. Text already rendered is returned unchanged.
 */
export function renderTerminalSafeText(value: string, options: TerminalSafeTextOptions = {}): string {
    const text = options.preserveLineFeeds ? value.replaceAll('\r\n', '\n') : value;
    let safeText = '';
    let column = 0;
    for (const character of text) {
        const codePoint = character.codePointAt(0);
        if (codePoint === undefined) continue;
        if (options.preserveLineFeeds && codePoint === 0x0a) {
            safeText += '\n';
            column = 0;
            continue;
        }
        let rendered = character;
        if (options.preserveLineFeeds && codePoint === 0x09) rendered = ' '.repeat(TAB_WIDTH - (column % TAB_WIDTH));
        else if (isUnsafeCodePoint(codePoint)) rendered = `\\u${codePoint.toString(16).padStart(4, '0')}`;
        safeText += rendered;
        column += rendered === character ? 1 : rendered.length;
    }
    return safeText;
}

/**
 * The invocation's IO with everything it writes to a terminal made inert.
 *
 * This is the one place that guarantees it: the entry point wraps the process's IO before any command runs, so
 * text a command forgot to render is escaped here. A pipe or a file still receives the exact text.
 */
export function createTerminalSafeIo(io: CliIo): CliIo {
    const forTerminal = (isTerminal: boolean, text: string): string =>
        isTerminal ? renderTerminalSafeText(text, { preserveLineFeeds: true }) : text;
    return {
        ...io,
        terminal: io.terminal === undefined ? undefined : createTerminalSafeTerminal(io.terminal),
        promptLine: (question) => io.promptLine(forTerminal(io.stderrIsTTY, question)),
        writeStdout: (text) => io.writeStdout(forTerminal(io.stdoutIsTTY, text)),
        writeStderr: (text) => io.writeStderr(forTerminal(io.stderrIsTTY, text)),
    };
}

/** The terminal with the text of every span made inert; the emphasis a span asks for is the CLI's own and is kept. */
function createTerminalSafeTerminal(terminal: CliTerminal): CliTerminal {
    const safe = (lines: readonly CliStyledLine[]): CliStyledLine[] =>
        lines.map((line) => line.map((span) => ({ ...span, text: renderTerminalSafeText(span.text) })));
    return {
        get columns() {
            return terminal.columns;
        },
        get rows() {
            return terminal.rows;
        },
        print: (lines) => terminal.print(safe(lines)),
        openFrame: () => {
            const frame = terminal.openFrame();
            return { ...frame, draw: (lines) => frame.draw(safe(lines)) };
        },
    };
}

/**
 * Matches what a terminal interprets or cannot show: C0, DEL and C1 controls, the zero-width space and no-break
 * space, line and paragraph separators, and the bidirectional controls that reorder the text around them. The two
 * zero-width joiners between them, U+200C and U+200D, pass: joined emoji and several scripts are spelled with them.
 */
function isUnsafeCodePoint(codePoint: number): boolean {
    return (
        codePoint <= 0x1f ||
        (codePoint >= 0x7f && codePoint <= 0x9f) ||
        codePoint === 0x200b ||
        codePoint === 0x200e ||
        codePoint === 0x200f ||
        (codePoint >= 0x2028 && codePoint <= 0x202e) ||
        (codePoint >= 0x2066 && codePoint <= 0x2069) ||
        codePoint === 0xfeff
    );
}
