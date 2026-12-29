import type { CliIo, CliStyledSpan } from '../core/cli-io.ts';
import { chooseMarks } from '../output/marks.ts';
import { accent, bold, dim, plain } from '../output/styled-text.ts';
import { foldList } from '../output/text-render.ts';

/** The Modem mark, drawn two pixels to a row. */
const MARK = ['     █████     ', '   █████████   ', '███████████████', '███████████████', '███▀███████▀███', '███ █ █▀█ █ ███'];
/** What stands beside each row of the mark. */
const MARK_CAPTIONS: readonly (CliStyledSpan | undefined)[] = [
    undefined,
    bold('Modem'),
    plain('Sign in, connect your tools, set up your agent.'),
    dim('modem.ai'),
];
/** The mark, its margin and the widest caption: a narrower terminal gets the captions alone. */
const BANNER_COLUMNS = 68;
const STEP_COUNT = 4;

/**
 * How the interactive setup speaks. On a terminal that shows emphasis its lines carry the mark, the accent
 * color and a row of lights for the steps done; anywhere else the same words are written as plain text.
 */
export interface SetupScreen {
    /** Writes one line; with no spans, an empty one. */
    say(...spans: readonly CliStyledSpan[]): void;
    /** Writes `lead` and the list after it, folded between items to the terminal's width and indented under the lead. */
    sayList(lead: string, items: readonly string[]): void;
    /** Writes that something worked. */
    sayDone(text: string): void;
    /** Opens the setup. */
    banner(): void;
    /** Starts a step: `title` completes "Step n of 4: ". */
    step(number: number, title: string): void;
    /** Shows `text` while `work` runs, so a wait on the network is not a silent pause, then takes the line away. */
    during<Result>(text: string, work: () => Promise<Result>): Promise<Result>;
}

/** Builds the screen for this invocation's terminal, or for plain stderr when there is none. */
export function createSetupScreen(io: CliIo): SetupScreen {
    const { terminal } = io;
    const marks = chooseMarks(io.platform);
    const say = (...spans: readonly CliStyledSpan[]): void => {
        if (terminal === undefined) io.writeStderr(`${spans.map((span) => span.text).join('')}\n`);
        else terminal.print([spans]);
    };
    return {
        say,
        sayList: (lead, items) => {
            const width = (terminal?.columns ?? 80) - 1;
            const [first = '', ...rest] = foldList(items, width - 2, width - lead.length - 1);
            say(plain(`${lead} ${first}`));
            for (const line of rest) say(plain(`  ${line}`));
        },
        sayDone: (text) => (terminal === undefined ? say(plain(text)) : say(accent(`${marks.done} `), plain(text))),
        banner: () => {
            if (terminal === undefined) {
                say(plain('Setting up Modem.'));
                return;
            }
            say();
            for (const [row, pixels] of MARK.entries()) {
                const caption = MARK_CAPTIONS[row];
                if (terminal.columns >= BANNER_COLUMNS) say(accent(pixels), ...(caption === undefined ? [] : [plain('     '), caption]));
                else if (caption !== undefined) say(caption);
            }
        },
        during: async (text, work) => {
            if (terminal === undefined) return work();
            const frame = terminal.openFrame();
            frame.draw([[dim(`${text}…`)]]);
            try {
                return await work();
            } finally {
                frame.draw([]);
                frame.close();
            }
        },
        step: (number, title) => {
            const heading = `Step ${number} of ${STEP_COUNT}: ${title}`;
            say();
            if (terminal === undefined) say(plain(heading));
            else say(accent(marks.picked.repeat(number)), dim(marks.open.repeat(STEP_COUNT - number)), plain('  '), bold(heading));
        },
    };
}
