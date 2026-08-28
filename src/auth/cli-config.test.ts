import { inspect } from 'node:util';
import { CliExit } from '../core/cli-errors.ts';
import { createTestCliIo, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { MODEM_PRODUCTION_API_URL, MODEM_PRODUCTION_DASHBOARD_URL, resolveCliCredential } from './cli-config.ts';

describe('fixed production URLs', () => {
    it('pins every API request and dashboard link to production', () => {
        expect(MODEM_PRODUCTION_API_URL).toBe('https://api.modem.dev/v1/');
        expect(MODEM_PRODUCTION_DASHBOARD_URL).toBe('https://app.modem.dev/');
    });
});

describe('resolveCliCredential', () => {
    it('uses only the stored file credential and never reads an environment, flag file, or stdin credential', async () => {
        const io = createTestCliIo({
            env: {
                HOME: TEST_CLI_HOME,
                MODEM_API_KEY: 'modem_environment',
                MODEM_API_URL: 'https://environment.example/v1',
            },
            files: {
                [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({ api_key: 'modem_stored' }),
                'flag-key.txt': 'modem_flag',
            },
            stdin: 'modem_stdin',
        });

        const credential = await resolveCliCredential(io);

        expect(credential.reveal()).toBe('modem_stored');
        expect(io.stdinReads.count).toBe(0);
    });

    it('keeps the stored secret redacted in strings and diagnostics', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({ api_key: 'modem_stored' }) },
        });

        const credential = await resolveCliCredential(io);

        expect(String(credential)).toBe('[REDACTED]');
        expect(inspect(credential)).toBe('RedactedCredential([REDACTED])');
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
            env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'modem_environment' },
            files: contents === undefined ? {} : { [TEST_CLI_CREDENTIAL_PATH]: contents },
        });

        let failure: CliExit | undefined;
        try {
            await resolveCliCredential(io);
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
        await expect(resolveCliCredential(unreadableIo)).rejects.toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            exitCode: 2,
            safeDetails: { reason: 'unreadable' },
            nextStep: undefined,
        } satisfies Partial<CliExit>);
    });
});
