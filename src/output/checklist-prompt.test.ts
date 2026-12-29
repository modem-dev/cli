import { createTestCliIo } from '../core/test-cli-io.ts';
import { askChecklist, type ChecklistItem } from './checklist-prompt.ts';

const AGENTS: readonly ChecklistItem[] = [
    { value: 'claude', label: 'Claude Code', note: 'found', suggested: true },
    { value: 'codex', label: 'Codex', note: 'installed', done: true },
    { value: 'cursor', label: 'Cursor', note: 'found', suggested: true },
    { value: 'gemini', label: 'Gemini CLI', note: 'not found' },
];
const REQUEST = { title: 'Install the skill for', action: 'install', items: AGENTS };
/** Enough rows that the list can be narrowed by typing. */
const MANY: readonly ChecklistItem[] = Array.from({ length: 20 }, (_, index) => ({
    value: `tool-${index + 1}`,
    label: `Tool ${index + 1}`,
}));

describe('askChecklist on a terminal', () => {
    it('opens with the suggested rows ticked, so Enter alone takes them', async () => {
        const io = createTestCliIo({ keys: ['enter'] });

        expect(await askChecklist(io, REQUEST)).toEqual(['claude', 'cursor']);
        expect(io.frames[0]).toEqual([
            'Install the skill for',
            '❯ ● Claude Code  found',
            '  ✓ Codex        installed',
            '  ● Cursor       found',
            '  ○ Gemini CLI   not found',
            '↑↓ move · space pick · enter install 2 · esc skip',
        ]);
        // What stays on screen is the answer on one line.
        expect(io.stderr.join('')).toBe('Install the skill for: Claude Code, Cursor\n');
        expect(io.prompts).toEqual([]);
    });

    it('moves past a row that is already done, wraps at either end, and toggles with space', async () => {
        const io = createTestCliIo({ keys: ['space', 'up', 'space', 'down', 'down', 'space', 'enter'] });

        // Claude Code off; up wraps to the last row, Gemini CLI on; down wraps to the first, then lands on Cursor: off.
        expect(await askChecklist(io, REQUEST)).toEqual(['gemini']);
        expect(io.frames.at(-2)).toContain('❯ ○ Cursor       found');
        expect(io.frames.at(-2)?.at(-1)).toBe('↑↓ move · space pick · enter install 1 · esc skip');
    });

    it('takes y and n in a short list, and ignores any other letter', async () => {
        expect(await askChecklist(createTestCliIo({ keys: ['q', 'Y'] }), REQUEST)).toEqual(['claude', 'cursor']);
        expect(await askChecklist(createTestCliIo({ keys: ['n'] }), REQUEST)).toEqual([]);
    });

    it('picks nothing when the person presses Esc, and nothing when input ends before an answer', async () => {
        const skipped = createTestCliIo({ keys: ['escape'] });

        expect(await askChecklist(skipped, REQUEST)).toEqual([]);
        expect(skipped.stderr.join('')).toBe('Install the skill for: none\n');
        expect(await askChecklist(createTestCliIo({ keys: [] }), REQUEST)).toEqual([]);
    });

    it('narrows a long list as the person types, and clears the filter once a row is ticked', async () => {
        const io = createTestCliIo({ keys: ['1', '9', 'space', 'TOOL 2', 'backspace', 'backspace', '7', 'space', 'enter'] });

        expect(await askChecklist(io, { title: 'Connect', action: 'connect', items: MANY })).toEqual(['tool-7', 'tool-19']);
        expect(io.frames[2]).toEqual(['Connect  /19', '❯ ○ Tool 19', '↑↓ move · space pick · enter continue · esc skip · type to filter']);
        // Ticking a row shows the whole list again, at that row.
        expect(io.frames[3]?.[0]).toBe('Connect');
        expect(io.frames[3]).toContain('❯ ● Tool 19');
    });

    it('says when the filter matches nothing; Esc clears it before it skips', async () => {
        const io = createTestCliIo({ keys: ['zzz', 'space', 'down', 'escape', 'down', 'space', 'escape'] });

        expect(await askChecklist(io, { title: 'Connect', action: 'connect', items: MANY })).toEqual([]);
        expect(io.frames[1]).toEqual([
            'Connect  /zzz',
            '  nothing matches',
            '↑↓ move · space pick · enter continue · esc skip · type to filter',
        ]);
        expect(io.frames[4]?.[0]).toBe('Connect');
    });

    it('scrolls a list longer than the terminal, saying how many rows are off each end', async () => {
        const io = createTestCliIo({ keys: [...Array.from({ length: 12 }, () => 'down'), 'enter'], terminalRows: 10 });

        await askChecklist(io, { title: 'Connect', action: 'connect', items: MANY });

        // One row short of the terminal's ten: the heading, a row kept for each scroll mark, five of the list, the hint.
        expect(io.frames[0]).toHaveLength(9);
        expect(io.frames[0]?.slice(0, 3)).toEqual(['Connect', '', '❯ ○ Tool 1']);
        expect(io.frames[0]?.at(-2)).toBe('  ↓ 15 more');
        expect(io.frames.at(-2)?.[1]).toBe('  ↑ 8 more');
        expect(io.frames.at(-2)).toContain('❯ ○ Tool 13');
        expect(io.frames.at(-2)?.at(-2)).toBe('  ↓ 7 more');
    });

    it('draws with characters every font has on Windows', async () => {
        const io = createTestCliIo({ keys: ['enter'], platform: 'win32' });

        await askChecklist(io, REQUEST);

        expect(io.frames[0]?.slice(1, 5)).toEqual([
            '> [x] Claude Code  found',
            '  [+] Codex        installed',
            '  [x] Cursor       found',
            '  [ ] Gemini CLI   not found',
        ]);
    });

    it('asks nothing when every row is already done', async () => {
        const io = createTestCliIo({ keys: ['enter'] });

        expect(await askChecklist(io, { ...REQUEST, items: [{ value: 'codex', label: 'Codex', done: true }] })).toEqual([]);
        expect(io.frames).toEqual([]);
    });
});

describe('askChecklist where the list cannot be redrawn', () => {
    it('prints the rows with numbers and takes Enter as the suggestion', async () => {
        const io = createTestCliIo({ answers: [''] });

        expect(await askChecklist(io, REQUEST)).toEqual(['claude', 'cursor']);
        expect(io.stderr.join('')).toContain(
            [
                'Install the skill for:',
                '  ● 1  Claude Code  found',
                '  ✓    Codex        installed',
                '  ● 2  Cursor       found',
                '  ○ 3  Gemini CLI   not found',
                '',
            ].join('\n'),
        );
        expect(io.prompts).toEqual(['Enter takes the ones marked ●. Or numbers or names to pick, or n for none: ']);
    });

    it('takes numbers and names in any mix, in list order', async () => {
        expect(await askChecklist(createTestCliIo({ answers: ['3, claude'] }), REQUEST)).toEqual(['claude', 'gemini']);
        expect(await askChecklist(createTestCliIo({ answers: ['Y'] }), REQUEST)).toEqual(['claude', 'cursor']);
    });

    it('asks again for a name or number that is not in the list, a row already done included', async () => {
        const io = createTestCliIo({ answers: ['codex', '4', 'cursor 9', '2'] });

        expect(await askChecklist(io, REQUEST)).toEqual(['cursor']);
        expect(io.stderr.join('').match(/That is not one of the choices listed\./gu)).toHaveLength(3);
    });

    it.each(['n', 'No', 'none'])('picks nothing for %s', async (answer) => {
        expect(await askChecklist(createTestCliIo({ answers: [answer] }), REQUEST)).toEqual([]);
    });

    it('picks nothing when stdin ends, whatever was suggested', async () => {
        expect(await askChecklist(createTestCliIo({ answers: [] }), REQUEST)).toEqual([]);
    });

    it('says Enter picks nothing when no row is suggested', async () => {
        const io = createTestCliIo({ answers: [''] });

        expect(await askChecklist(io, { title: 'Connect', action: 'connect', items: MANY.slice(0, 2) })).toEqual([]);
        expect(io.prompts).toEqual(['Numbers or names to pick, or Enter for none: ']);
    });
});
