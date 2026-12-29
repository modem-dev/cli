import { renderFrame, renderStyledLines } from './terminal-frame.ts';

const ESC = '\u001b[';

describe('lines drawn on a terminal', () => {
    it('wraps each span in its emphasis and ends every line', () => {
        const text = renderStyledLines(
            [
                [{ text: '✓ ', style: 'accent' }, { text: 'Slack', style: 'bold' }, { text: ' is connected' }],
                [{ text: 'note', style: 'dim' }],
            ],
            true,
        );

        expect(text).toBe(`${ESC}38;5;36m✓ ${ESC}0m${ESC}1mSlack${ESC}0m is connected\n${ESC}2mnote${ESC}0m\n`);
    });

    it('leaves the accent color out when color is off, and keeps bold and dim', () => {
        const text = renderStyledLines(
            [
                [
                    { text: 'a', style: 'accent' },
                    { text: 'b', style: 'bold' },
                    { text: 'c', style: 'dim' },
                ],
            ],
            false,
        );

        expect(text).toBe(`a${ESC}1mb${ESC}0m${ESC}2mc${ESC}0m\n`);
    });

    it('writes no codes around an empty span or an empty line', () => {
        expect(renderStyledLines([[{ text: '', style: 'dim' }], []], true)).toBe('\n\n');
    });
});

describe('a frame redrawn in place', () => {
    const terminal = { columns: 12, rows: 4, color: true };

    it('starts where it is the first time: no cursor movement, only an erase', () => {
        expect(renderFrame([[{ text: 'one' }], [{ text: 'two' }]], 0, terminal)).toEqual({ text: `\r${ESC}0Jone\ntwo\n`, rows: 2 });
    });

    it('goes back up over the rows it drew before', () => {
        expect(renderFrame([[{ text: 'one' }]], 2, terminal).text).toBe(`${ESC}2A\r${ESC}0Jone\n`);
    });

    it('cuts a line one column short of the width, keeping the emphasis of what is left', () => {
        const frame = renderFrame(
            [
                [
                    { text: '❯ ', style: 'accent' },
                    { text: 'Microsoft Teams', style: 'bold' },
                    { text: '  found', style: 'dim' },
                ],
            ],
            0,
            terminal,
        );

        // Eleven columns: the pointer, then nine of the name with the mark that something was cut.
        expect(frame.text).toBe(`\r${ESC}0J${ESC}38;5;36m❯ ${ESC}0m${ESC}1mMicrosof…${ESC}0m\n`);
    });

    it('drops a span that starts past the edge', () => {
        expect(renderFrame([[{ text: '12345678901' }, { text: 'gone' }]], 0, terminal).text).toBe(`\r${ESC}0J12345678901\n`);
    });

    it('cuts the frame one row short of the height, so the terminal never scrolls it', () => {
        const lines = ['a', 'b', 'c', 'd', 'e'].map((text) => [{ text }]);

        expect(renderFrame(lines, 0, terminal)).toEqual({ text: `\r${ESC}0Ja\nb\nc\n`, rows: 3 });
    });

    it('still draws one row and one column in a terminal that reports no size', () => {
        expect(renderFrame([[{ text: 'abc' }], [{ text: 'd' }]], 0, { columns: 0, rows: 0, color: true })).toEqual({
            text: `\r${ESC}0J…\n`,
            rows: 1,
        });
    });
});
