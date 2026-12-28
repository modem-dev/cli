import { CliExit } from '../core/cli-errors.ts';
import { createTestCliIo, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { MODEM_PRODUCTION_API_URL, MODEM_PRODUCTION_DASHBOARD_URL, resolveModemOrigins } from './cli-config.ts';
import { resolveCliSession } from './cli-session.ts';

describe('API and dashboard origins', () => {
    it('defaults to production', () => {
        expect(MODEM_PRODUCTION_API_URL).toBe('https://api.modem.dev/v1/');
        expect(MODEM_PRODUCTION_DASHBOARD_URL).toBe('https://app.modem.dev/');
        const origins = resolveModemOrigins(createTestCliIo());
        expect(origins.apiUrl.toString()).toBe('https://api.modem.dev/v1/');
        expect(origins.appUrl.toString()).toBe('https://app.modem.dev/');
    });

    it('accepts https overrides and plain http only on loopback, for local testing', () => {
        const origins = resolveModemOrigins(
            createTestCliIo({ env: { MODEM_API_URL: 'http://localhost:3000/api/v1', MODEM_APP_URL: 'http://127.0.0.1:3000/ignored' } }),
        );
        expect(origins.apiUrl.toString()).toBe('http://localhost:3000/api/v1/');
        expect(origins.appUrl.toString()).toBe('http://127.0.0.1:3000/');
    });

    it.each([
        ['MODEM_API_URL', 'http://api.example.com/v1'],
        ['MODEM_APP_URL', 'https://user:pass@app.example.com'],
        ['MODEM_APP_URL', 'https://app.example.com/?next=x'],
        ['MODEM_API_URL', 'not a url'],
    ])('refuses %s=%s', (variable, value) => {
        expect(() => resolveModemOrigins(createTestCliIo({ env: { [variable]: value } }))).toThrow(
            expect.objectContaining({ code: 'CLI_ORIGIN_OVERRIDE_INVALID', exitCode: 3 }),
        );
    });
});

describe('stored credential failures', () => {
    it('never reads a flag file or stdin credential', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'modem_environment' },
            files: { 'flag-key.txt': 'modem_flag' },
            stdin: 'modem_stdin',
        });

        const session = await resolveCliSession({ io, fetchImplementation: fetch });

        expect(session.secrets).toEqual(['modem_environment']);
        expect(io.stdinReads.count).toBe(0);
    });

    it.each([
        ['missing', undefined, 'missing', 'No Modem credential is stored; run `modem auth login`'],
        ['malformed', '{"api_key":', 'invalid', 'Stored Modem credential is invalid; run `modem auth login`'],
        [
            'invalid',
            JSON.stringify({ api_key: 'modem_stored', base_url: 'https://custom.example/v1' }),
            'invalid',
            'Stored Modem credential is invalid; run `modem auth login`',
        ],
    ])('directs the user to login when the stored credential is %s', async (_condition, contents, reason, message) => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: contents === undefined ? {} : { [TEST_CLI_CREDENTIAL_PATH]: contents },
        });

        let failure: CliExit | undefined;
        try {
            await resolveCliSession({ io, fetchImplementation: fetch });
        } catch (cause) {
            if (!(cause instanceof CliExit)) throw cause;
            failure = cause;
        }

        expect(failure).toBeInstanceOf(CliExit);
        // A repairable reason names itself and offers the exact login recovery.
        expect(failure).toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            exitCode: 2,
            message,
            safeDetails: { reason },
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login'] },
        } satisfies Partial<CliExit>);
    });

    it('identifies an unreadable credential without offering executable recovery', async () => {
        const unreadableIo = {
            ...createTestCliIo({ env: { HOME: TEST_CLI_HOME } }),
            inspectPath: async () => ({ kind: 'other' }) as const,
            readFile: async () => {
                throw new Error('EACCES: permission denied');
            },
        };
        await expect(resolveCliSession({ io: unreadableIo, fetchImplementation: fetch })).rejects.toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            exitCode: 2,
            safeDetails: { reason: 'unreadable' },
            nextStep: undefined,
        } satisfies Partial<CliExit>);
    });
});
