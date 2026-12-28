import { renderArgv, renderFailureText, renderGenericText, renderTextTable } from './text-render.ts';

describe('renderGenericText', () => {
    it('renders a flat object as key: value lines and nests objects by indentation', () => {
        expect(renderGenericText({ id: 't1', owner: { name: 'Ada', active: true }, tags: ['a', 'b'] })).toBe(
            ['id: t1', 'owner:', '  name: Ada', '  active: true', 'tags: a, b'].join('\n'),
        );
    });

    it('renders a list of flat records as an aligned table', () => {
        expect(
            renderGenericText([
                { id: 't1', title: 'Login loop' },
                { id: 't22', title: 'SSO' },
            ]),
        ).toBe(['ID   TITLE', 't1   Login loop', 't22  SSO'].join('\n'));
    });

    it('renders scalars and says so when a list is empty', () => {
        expect(renderGenericText('plain')).toBe('plain');
        expect(renderGenericText(42)).toBe('42');
        expect(renderGenericText([])).toBe('(none)');
    });
});

describe('renderTextTable', () => {
    it('pads every column to its widest cell and never leaves trailing spaces', () => {
        const table = renderTextTable(
            [
                { a: 'x', b: 'long value' },
                { a: 'longer', b: 'y' },
            ],
            [
                { field: 'a', heading: 'first' },
                { field: 'b', heading: 'second' },
            ],
        );

        expect(table).toBe(['FIRST   SECOND', 'x       long value', 'longer  y'].join('\n'));
        expect(table.split('\n').every((line) => line === line.trimEnd())).toBe(true);
    });
});

describe('renderFailureText', () => {
    it('shows the message, the stable code and the next command', () => {
        const text = renderFailureText({
            protocol_version: '1',
            ok: false,
            data: null,
            error: { code: 'CLI_AUTH_REQUIRED', message: 'Sign in first', retryable: false, details: {} },
            meta: {},
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });

        expect(text).toBe('error: Sign in first\n  code: CLI_AUTH_REQUIRED\n  next: modem auth login');
    });
});

describe('renderArgv', () => {
    it('quotes only the arguments a shell would split or expand', () => {
        expect(renderArgv(['modem', 'ask', 'two words', '--input', '{"a":1}', "it's"])).toBe(
            `modem ask 'two words' --input '{"a":1}' 'it'\\''s'`,
        );
    });
});
