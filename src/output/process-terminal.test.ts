import { PassThrough } from 'node:stream';
import type { CliKey } from '../core/cli-io.ts';
import { createProcessTerminal, decodeTerminalKeys } from './process-terminal.ts';
import { HIDE_CURSOR, SHOW_CURSOR } from './terminal-frame.ts';

const ESC = '\u001b[';

/** A stream that takes bytes as a terminal's stdin does, and records each change of its raw mode. */
function createTerminal(size: { columns: number; rows: number; color: boolean } = { columns: 40, rows: 10, color: true }) {
    const rawModes: boolean[] = [];
    const written: string[] = [];
    const events: string[] = [];
    /** The Esc bytes being held, each released by calling it. */
    const held: (() => void)[] = [];
    const input = Object.assign(new PassThrough(), {
        setRawMode: (mode: boolean) => {
            rawModes.push(mode);
            events.push(mode ? 'raw' : 'cooked');
        },
    });
    const terminal = createProcessTerminal({
        input,
        write: (text) => written.push(text),
        measure: () => size,
        releaseInput: () => events.push('released'),
        interrupt: () => events.push('interrupt'),
        holdEscape: (release) => {
            held.push(release);
            return () => void held.splice(held.indexOf(release), 1);
        },
    });
    return { terminal, input, rawModes, written, events, size, held };
}

async function readKeys(frame: { readKey(): Promise<CliKey | undefined> }, count: number): Promise<(CliKey | undefined)[]> {
    const keys: (CliKey | undefined)[] = [];
    for (let index = 0; index < count; index++) keys.push(await frame.readKey());
    return keys;
}

describe('the process terminal', () => {
    it('reads the keys a terminal sends, one at a time, and gives the terminal back when the frame closes', async () => {
        const { terminal, input, rawModes, written, events } = createTerminal();

        const frame = terminal.openFrame();
        // Down, up, a letter, a space, backspace, Enter: the bytes a terminal sends for each.
        input.write(`${ESC}B${ESC}Ag \u007f\r`);
        const keys = await readKeys(frame, 6);
        frame.close();

        expect(keys).toEqual([
            { kind: 'down' },
            { kind: 'up' },
            { kind: 'text', text: 'g' },
            { kind: 'space' },
            { kind: 'backspace' },
            { kind: 'enter' },
        ]);
        // Whatever read lines from the input lets go of it before a key is taken.
        expect(events).toEqual(['released', 'raw', 'cooked']);
        expect(rawModes).toEqual([true, false]);
        expect([written[0], written.at(-1)]).toEqual([HIDE_CURSOR, SHOW_CURSOR]);
        expect(input.isPaused()).toBe(true);
    });

    it('closes the frame before it raises Ctrl-C, so the terminal is the person’s again whatever the handler does', async () => {
        const { terminal, input, events, written } = createTerminal();
        const frame = terminal.openFrame();
        const key = frame.readKey();

        input.write('g\u0003\r');

        expect(events).toEqual(['released', 'raw', 'cooked', 'interrupt']);
        expect(written.at(-1)).toBe(SHOW_CURSOR);
        // The key before it was read; nothing after it is, since the interrupt ends the wait.
        expect(await key).toEqual({ kind: 'text', text: 'g' });
        expect(await Promise.race([frame.readKey(), Promise.resolve('pending')])).toBe('pending');
    });

    it('reads Ctrl-D, and the end of input, as no key', async () => {
        const { terminal, input } = createTerminal();
        const frame = terminal.openFrame();

        input.write('\u0004');
        expect(await frame.readKey()).toBeUndefined();
        input.end();
        expect(await frame.readKey()).toBeUndefined();
    });

    it('moves with Ctrl-P and Ctrl-N, and ignores keys no prompt uses', async () => {
        const { terminal, input } = createTerminal();
        const frame = terminal.openFrame();

        // Ctrl-P, Ctrl-N, Ctrl-A, Alt-x, F5, Tab, Right, then a letter with an accent.
        input.write(`\u0010\u000e\u0001\u001bx${ESC}15~\t${ESC}Cé`);

        expect(await readKeys(frame, 3)).toEqual([{ kind: 'up' }, { kind: 'down' }, { kind: 'text', text: 'é' }]);
    });

    it('takes a lone Esc byte as the Esc key once the moment it is held for has passed', async () => {
        const { terminal, input, held } = createTerminal();
        const frame = terminal.openFrame();

        input.write('\u001b');
        expect(held).toHaveLength(1);
        held.shift()?.();

        expect(await frame.readKey()).toEqual({ kind: 'escape' });
    });

    it('reads a sequence that arrives in pieces as its one key, never as Esc', async () => {
        const { terminal, input, held } = createTerminal();
        const frame = terminal.openFrame();

        input.write('\u001b');
        input.write('[');
        input.write('B\r');

        // Each piece that followed ended the wait for the one before it.
        expect(held).toEqual([]);
        expect(await readKeys(frame, 2)).toEqual([{ kind: 'down' }, { kind: 'enter' }]);
    });

    it('drops the start of a sequence that never finishes, and stops holding when the frame closes', async () => {
        const { terminal, input, held } = createTerminal();
        const frame = terminal.openFrame();

        input.write(`${ESC}1`);
        held.shift()?.();
        input.write('y\u001b');
        frame.close();

        expect(held).toEqual([]);
        expect(await frame.readKey()).toEqual({ kind: 'text', text: 'y' });
    });

    it('puts together a character whose bytes arrive apart', async () => {
        const { terminal, input } = createTerminal();
        const frame = terminal.openFrame();
        const bytes = Buffer.from('é');

        input.write(bytes.subarray(0, 1));
        input.write(bytes.subarray(1));

        expect(await frame.readKey()).toEqual({ kind: 'text', text: 'é' });
    });

    it('redraws a frame over the rows it drew before, at the size the terminal has now', () => {
        const { terminal, written, size } = createTerminal();
        const frame = terminal.openFrame();

        frame.draw([[{ text: 'Connect' }], [{ text: '❯ ○ Slack' }]]);
        size.columns = 6;
        frame.draw([[{ text: 'Connect' }]]);
        frame.close();
        frame.draw([[{ text: 'after it closed' }]]);
        frame.close();

        expect(written).toEqual([HIDE_CURSOR, `\r${ESC}0JConnect\n❯ ○ Slack\n`, `${ESC}2A\r${ESC}0JConn…\n`, SHOW_CURSOR]);
    });

    it('prints lines that stay, and reports the size it measures', () => {
        const { terminal, written, size } = createTerminal({ columns: 100, rows: 30, color: false });

        terminal.print([[{ text: 'Step 1', style: 'accent' }]]);
        size.columns = 72;

        expect(written).toEqual(['Step 1\n']);
        expect([terminal.columns, terminal.rows]).toEqual([72, 30]);
    });

    it('closes a frame left open when another opens, and when the command ends', () => {
        const { terminal, rawModes } = createTerminal();

        terminal.restore();
        terminal.openFrame();
        terminal.openFrame();
        terminal.restore();
        terminal.restore();

        expect(rawModes).toEqual([true, false, true, false]);
    });
});

describe('what a terminal sends, as keys', () => {
    it('reads arrows in both forms a terminal sends them, and Enter, space and backspace', () => {
        expect(decodeTerminalKeys(`${ESC}A\u001bOB\r \u007f\b\n`)).toEqual({
            keys: [
                { kind: 'up' },
                { kind: 'down' },
                { kind: 'enter' },
                { kind: 'space' },
                { kind: 'backspace' },
                { kind: 'backspace' },
                { kind: 'enter' },
            ],
            rest: '',
        });
    });

    it('reads a pasted line ending as one Enter, and each character of typed text as a key', () => {
        expect(decodeTerminalKeys('g🙂\r\n').keys).toEqual([{ kind: 'text', text: 'g' }, { kind: 'text', text: '🙂' }, { kind: 'enter' }]);
    });

    it('reads Esc pressed twice as Esc, with the second still to settle', () => {
        expect(decodeTerminalKeys('\u001b\u001b')).toEqual({ keys: [{ kind: 'escape' }], rest: '\u001b' });
    });

    it.each(['\u001b', '\u001b[', '\u001b[1;', '\u001bO'])('holds back %j, the start of a sequence', (start) => {
        expect(decodeTerminalKeys(`y${start}`)).toEqual({ keys: [{ kind: 'text', text: 'y' }], rest: start });
    });

    it('reports Ctrl-C and Ctrl-D for the terminal to act on', () => {
        expect(decodeTerminalKeys('\u0003\u0004').keys).toEqual([{ kind: 'interrupt' }, { kind: 'end' }]);
    });
});
