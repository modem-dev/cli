import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { CliKey, CliLiveFrame, CliTerminal } from '../core/cli-io.ts';
import { HIDE_CURSOR, renderFrame, renderStyledLines, SHOW_CURSOR, type TerminalRenderOptions } from './terminal-frame.ts';

/** A stream whose terminal can deliver single keys, as `process.stdin` does on a terminal. */
type KeyInput = Readable & { setRawMode(mode: boolean): void };

/** What the terminal is made of; everything is passed in, so it can be driven without a real terminal. */
export interface ProcessTerminalParts {
    readonly input: KeyInput;
    /** Writes to stderr. */
    readonly write: (text: string) => void;
    /** The terminal's size and color, read at each draw because a window can be resized. */
    readonly measure: () => TerminalRenderOptions;
    /** Stops whatever else reads `input`, so a line reader does not also take the keys. */
    readonly releaseInput: () => void;
    /** Ctrl-C was pressed. Single-key input keeps the terminal from raising the signal itself. */
    readonly interrupt: () => void;
    /**
     * Calls `release` a moment later, unless the function it returns is called first. An Esc byte is held that
     * long to see whether it begins a longer key: a terminal sends a whole sequence at once, so the moment only
     * has to outlast a sequence split in transit, and is too short for a person to feel.
     */
    readonly holdEscape: (release: () => void) => () => void;
}

/** A terminal, and the way to give it back when a command ends with a frame still open. */
export interface ProcessTerminal extends CliTerminal {
    /** Closes the open frame, if any. */
    restore(): void;
}

/** One thing a terminal sent: a key a prompt reads, Ctrl-C, or the end of input (Ctrl-D). */
export type TerminalKey = CliKey | { readonly kind: 'interrupt' } | { readonly kind: 'end' };

const ESCAPE = '\u001b';
/** What follows the Esc byte in a whole key: CSI or SS3 (arrows and function keys), or the key pressed with Alt. */
const SEQUENCE_BODY_PATTERN = /^(?:\[[0-?]*[ -/]*[@-~]|O[@-~]|[^[O])/u;
/** The start of such a body, with more to come. Nothing at all is one: a lone Esc byte, until the moment passes. */
const PARTIAL_BODY_PATTERN = /^(?:\[[0-?]*[ -/]*|O)?$/u;
/** The sequences a prompt reads, by body. Every other one is a key no prompt uses, and is dropped whole. */
const SEQUENCE_KEYS: Readonly<Record<string, TerminalKey>> = {
    '[A': { kind: 'up' },
    OA: { kind: 'up' },
    '[B': { kind: 'down' },
    OB: { kind: 'down' },
};
/** Ctrl-P and Ctrl-N move like the arrows, as they do in a shell. */
const CHARACTER_KEYS: Readonly<Record<string, TerminalKey>> = {
    '\r': { kind: 'enter' },
    '\n': { kind: 'enter' },
    ' ': { kind: 'space' },
    '\u007f': { kind: 'backspace' },
    '\b': { kind: 'backspace' },
    '\u0003': { kind: 'interrupt' },
    '\u0004': { kind: 'end' },
    '\u0010': { kind: 'up' },
    '\u000e': { kind: 'down' },
};

/**
 * Splits what a terminal sent into keys. `rest` is the start of a sequence that has not all arrived: the caller
 * gives it back with what comes next, or takes a lone Esc byte as the Esc key once nothing follows it.
 */
export function decodeTerminalKeys(text: string): { readonly keys: readonly TerminalKey[]; readonly rest: string } {
    const keys: TerminalKey[] = [];
    let rest = text;
    while (rest !== '') {
        if (rest.startsWith(ESCAPE)) {
            const after = rest.slice(1);
            if (PARTIAL_BODY_PATTERN.test(after)) break;
            const body = SEQUENCE_BODY_PATTERN.exec(after)?.[0];
            // Esc again before anything else arrived is the Esc key. Any other byte that starts no sequence is noise.
            if (after.startsWith(ESCAPE)) keys.push({ kind: 'escape' });
            else if (body !== undefined && SEQUENCE_KEYS[body] !== undefined) keys.push(SEQUENCE_KEYS[body]);
            rest = after.startsWith(ESCAPE) || body === undefined ? after : after.slice(body.length);
            continue;
        }
        const character = String.fromCodePoint(rest.codePointAt(0) ?? 0);
        // Enter is a carriage return; pasted text can end its lines with both.
        rest = rest.slice(rest.startsWith('\r\n') ? 2 : character.length);
        const key = CHARACTER_KEYS[character];
        if (key !== undefined) keys.push(key);
        else if (!/\p{Cc}/u.test(character)) keys.push({ kind: 'text', text: character });
    }
    return { keys, rest };
}

/** Builds the terminal for the process's own streams. */
export function createProcessTerminal(parts: ProcessTerminalParts): ProcessTerminal {
    let openFrame: CliLiveFrame | undefined;
    return {
        get columns() {
            return parts.measure().columns;
        },
        get rows() {
            return parts.measure().rows;
        },
        print: (lines) => parts.write(renderStyledLines(lines, parts.measure().color)),
        openFrame: () => {
            openFrame?.close();
            const frame = createLiveFrame(parts);
            openFrame = frame;
            return frame;
        },
        restore: () => openFrame?.close(),
    };
}

function createLiveFrame(parts: ProcessTerminalParts): CliLiveFrame {
    const { input } = parts;
    const queued: (CliKey | undefined)[] = [];
    let deliver: ((key: CliKey | undefined) => void) | undefined;
    let drawnRows = 0;
    let isClosed = false;

    const push = (key: CliKey | undefined): void => {
        if (deliver === undefined) {
            queued.push(key);
            return;
        }
        const resolve = deliver;
        deliver = undefined;
        resolve(key);
    };
    const decoder = new StringDecoder('utf8');
    let held = '';
    let cancelHold: (() => void) | undefined;
    const releaseHeld = (): void => {
        cancelHold = undefined;
        // Nothing followed: a lone Esc byte was the Esc key, and any other start of a sequence was noise.
        if (held === ESCAPE) push({ kind: 'escape' });
        held = '';
    };
    const onData = (chunk: Buffer | string): void => {
        cancelHold?.();
        cancelHold = undefined;
        const { keys, rest } = decodeTerminalKeys(held + decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        held = rest;
        for (const key of keys) {
            if (key.kind === 'interrupt') {
                close();
                parts.interrupt();
                return;
            }
            // Ctrl-D ends input here, as it does for a line reader.
            if (key.kind === 'end') push(undefined);
            else push(key);
        }
        if (held !== '') cancelHold = parts.holdEscape(releaseHeld);
    };
    const onEnd = (): void => push(undefined);
    const close = (): void => {
        if (isClosed) return;
        isClosed = true;
        cancelHold?.();
        input.off('data', onData);
        input.off('end', onEnd);
        input.setRawMode(false);
        input.pause();
        parts.write(SHOW_CURSOR);
    };

    parts.releaseInput();
    input.on('data', onData);
    input.on('end', onEnd);
    input.setRawMode(true);
    input.resume();
    parts.write(HIDE_CURSOR);

    return {
        draw: (lines) => {
            if (isClosed) return;
            const frame = renderFrame(lines, drawnRows, parts.measure());
            drawnRows = frame.rows;
            parts.write(frame.text);
        },
        readKey: () => {
            if (queued.length > 0) return Promise.resolve(queued.shift());
            return new Promise((resolve) => {
                deliver = resolve;
            });
        },
        close,
    };
}
