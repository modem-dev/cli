import { detectAgentHost } from './agent-environment.ts';
import { openInBrowser } from './browser-open.ts';
import { createTestCliIo } from './test-cli-io.ts';

describe('opening a browser', () => {
    const URL_WITH_QUERY = 'https://app.modem.dev/cli/agent-claim?token=t&utm_source=modem_cli';

    it.each([
        ['darwin', 'open', [URL_WITH_QUERY]],
        ['linux', 'xdg-open', [URL_WITH_QUERY]],
        ['win32', 'rundll32', ['url.dll,FileProtocolHandler', URL_WITH_QUERY]],
    ] as const)('uses the default handler on %s, with a deadline', async (platform, command, args) => {
        const timeouts: (number | undefined)[] = [];
        const io = createTestCliIo({ platform, runCommand: () => ({ code: 0, stdout: '', stderr: '' }) });
        const runCommand = io.runCommand;
        const observed = {
            ...io,
            runCommand: (...call: Parameters<typeof runCommand>) => {
                timeouts.push(call[2]?.timeoutMs);
                return runCommand(...call);
            },
        };

        expect(await openInBrowser(observed, URL_WITH_QUERY)).toBe(true);

        expect(io.commands).toEqual([{ command, args }]);
        expect(timeouts).toEqual([5_000]);
    });

    it.each([
        'file:///C:/Windows/System32/calc.exe',
        'javascript:alert(1)',
        'http://app.modem.dev/claim',
        'https://user:pass@app.modem.dev/claim',
        '--help',
    ])('never hands %s to a handler', async (url) => {
        const io = createTestCliIo({ platform: 'win32', runCommand: () => ({ code: 0, stdout: '', stderr: '' }) });

        expect(await openInBrowser(io, url)).toBe(false);

        expect(io.commands).toEqual([]);
    });

    it('opens plain http on this machine, and passes no character that could end the argument', async () => {
        const io = createTestCliIo({ platform: 'win32', runCommand: () => ({ code: 0, stdout: '', stderr: '' }) });

        expect(await openInBrowser(io, 'http://localhost:3000/claim?a="b" c&calc.exe')).toBe(true);

        expect(io.commands[0]?.args.at(-1)).toBe('http://localhost:3000/claim?a=%22b%22%20c&calc.exe');
    });

    it('says no browser opened when the handler is missing or fails', async () => {
        const missing = createTestCliIo();
        const failing = createTestCliIo({ runCommand: () => ({ code: 3, stdout: '', stderr: 'no display' }) });

        expect(await openInBrowser(missing, URL_WITH_QUERY)).toBe(false);
        expect(await openInBrowser(failing, URL_WITH_QUERY)).toBe(false);
    });
});

describe('detecting the coding agent that runs the CLI', () => {
    it.each([
        ['CLAUDECODE', 'claude'],
        ['CURSOR_AGENT', 'cursor'],
        ['CODEX_SANDBOX', 'codex'],
        ['GEMINI_CLI', 'gemini'],
        ['AI_AGENT', 'other'],
    ])('reads %s as %s', (name, host) => {
        expect(detectAgentHost(createTestCliIo({ env: { [name]: '1' } }))).toBe(host);
    });

    it('prefers the specific marker over the generic one, and ignores a blank one', () => {
        expect(detectAgentHost(createTestCliIo({ env: { AI_AGENT: '1', CURSOR_AGENT: '1' } }))).toBe('cursor');
        expect(detectAgentHost(createTestCliIo({ env: { CLAUDECODE: ' ' } }))).toBeUndefined();
        expect(detectAgentHost(createTestCliIo())).toBeUndefined();
    });
});
