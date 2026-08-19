import { renderTerminalSafeText } from './terminal-safe-text.ts';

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
});
