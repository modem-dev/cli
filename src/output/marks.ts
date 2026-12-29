/** The marks lists and summaries are drawn with. In one set every mark but the pointer is the same width. */
export interface Marks {
    /** Beside the row the cursor is on. */
    readonly pointer: string;
    /** A row that is ticked. */
    readonly picked: string;
    /** A row that is not ticked, or a part not done yet. */
    readonly open: string;
    /** In place already. */
    readonly done: string;
    /** Something is wrong there. */
    readonly problem: string;
}

const MARKS: Marks = { pointer: '❯', picked: '●', open: '○', done: '✓', problem: '!' };
/** A Windows console's fonts lack those, so it gets the characters every font has. */
const PLAIN_MARKS: Marks = { pointer: '>', picked: '[x]', open: '[ ]', done: '[+]', problem: '[!]' };

/** The marks this platform's terminals can show. */
export function chooseMarks(platform: NodeJS.Platform): Marks {
    return platform === 'win32' ? PLAIN_MARKS : MARKS;
}
