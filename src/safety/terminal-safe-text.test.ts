import { createTestCliIo } from '../core/test-cli-io.ts';
import { createTerminalSafeIo, renderTerminalSafeText } from './terminal-safe-text.ts';

describe('terminal-safe text', () => {
    it('makes ANSI, OSC, carriage-return, and backspace controls inert', () => {
        const hostile = '\u001B[31mred\u001B]8;;https://evil.test\u0007link\u001B]8;;\u0007\rreplace\b';

        const rendered = renderTerminalSafeText(hostile);

        expect(rendered).toContain('\\u001b[31mred');
        expect(rendered).toContain('\\u001b]8;;https://evil.test\\u0007');
        expect(rendered).toContain('\\u000dreplace\\u0008');
        expect(rendered).not.toContain('\u001B');
    });

    it('can preserve line feeds while escaping other controls in a response body', () => {
        expect(renderTerminalSafeText('first\nsecond\rthird', { preserveLineFeeds: true })).toBe('first\nsecond\\u000dthird');
    });

    it.each([0x200b, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff])(
        'shows the invisible code point %i',
        (codePoint) => {
            const hex = codePoint.toString(16);

            expect(renderTerminalSafeText(`a${String.fromCodePoint(codePoint)}b`)).toBe(`a\\u${hex}b`);
            expect(renderTerminalSafeText(`a${String.fromCodePoint(codePoint)}b`, { preserveLineFeeds: true })).toBe(`a\\u${hex}b`);
        },
    );

    it.each(['👨\u200D👩\u200D👧', 'می\u200Cخواهم'])('leaves the joiners %s is spelled with', (text) => {
        expect(renderTerminalSafeText(text)).toBe(text);
        expect(renderTerminalSafeText(text, { preserveLineFeeds: true })).toBe(text);
    });

    it('expands tabs to tab stops and reads CRLF as a line feed in multi-line text', () => {
        expect(renderTerminalSafeText('ab\tc\r\n\td\r', { preserveLineFeeds: true })).toBe('ab      c\n        d\\u000d');
    });

    it('renders text already rendered unchanged', () => {
        const once = renderTerminalSafeText('\u001B[2J\t\u202E x\r\ny', { preserveLineFeeds: true });

        expect(renderTerminalSafeText(once, { preserveLineFeeds: true })).toBe(once);
    });
});

describe('terminal-safe IO', () => {
    const hostile = 'name\u001B]52;c;aGk=\u0007';
    const inert = 'name\\u001b]52;c;aGk=\\u0007';

    it('escapes everything written to a terminal, questions included', async () => {
        const io = createTestCliIo({ stdoutIsTTY: true, stderrIsTTY: true });
        const safeIo = createTerminalSafeIo(io);

        safeIo.writeStdout(hostile);
        safeIo.writeStderr(hostile);
        await safeIo.promptLine(hostile);

        expect(io.stdout).toEqual([inert]);
        expect(io.stderr).toEqual([inert, inert]);
    });

    it('leaves what goes to a pipe exactly as it was', () => {
        const io = createTestCliIo();
        const safeIo = createTerminalSafeIo(io);

        safeIo.writeStdout(hostile);
        safeIo.writeStderr(hostile);

        expect([io.stdout, io.stderr]).toEqual([[hostile], [hostile]]);
    });
});
