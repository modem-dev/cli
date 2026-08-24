import { CliExit } from '../core/cli-errors.ts';
import { createTestCliIo, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME, type TestCliIo } from '../core/test-cli-io.ts';
import { createModemCliCommand } from './api-command.ts';

const LOGIN_URL = 'https://app.modem.dev/org/settings/api-keys?create=cli';
const REVOKE_URL = 'https://app.modem.dev/org/settings/api-keys';
const WHOAMI_URL = 'https://api.modem.dev/v1/whoami';
const CREDENTIAL_PATH = TEST_CLI_CREDENTIAL_PATH;
/** The key an interactive login pastes; distinct from any pre-existing stored credential a test seeds. */
const VALID_API_KEY = 'modem_pasted_key';
const WHOAMI_BODY = JSON.stringify({ organization: { id: '1', name: 'Acme', slug: 'acme' } });

function jsonResponse(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

/** Builds the real auth command around deterministic terminal and HTTP boundaries. */
function loginCommand(io: TestCliIo, fetchImplementation: Parameters<typeof createModemCliCommand>[0]['fetchImplementation']) {
    return createModemCliCommand({ io, fetchImplementation });
}

/** Returns the exact serialized credential file so preservation checks do not depend on its schema parser. */
function storedCredentialFile(io: TestCliIo): string | undefined {
    return io.files.get(CREDENTIAL_PATH);
}

describe('modem auth login', () => {
    it('opens the exact dashboard URL, immediately prompts for a paste, verifies against the exact whoami URL, then writes', async () => {
        const events: string[] = [];
        const baseIo = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            stdinIsTTY: true,
            platform: 'linux',
            secrets: [`  ${VALID_API_KEY}  `],
            runCommand: () => {
                events.push('open');
                return { code: 0, stdout: '', stderr: '' };
            },
        });
        const promptSecret = baseIo.promptSecret;
        const renameFile = baseIo.renameFile;
        const io: TestCliIo = {
            ...baseIo,
            promptSecret: async (prompt) => {
                events.push('prompt');
                return promptSecret(prompt);
            },
            renameFile: async (temporaryPath, credentialPath) => {
                events.push('write');
                return renameFile(temporaryPath, credentialPath);
            },
        };
        const requests: { url: string; authorization: string | null }[] = [];

        await loginCommand(io, async (input, init) => {
            events.push('verify');
            requests.push({ url: String(input), authorization: new Headers(init?.headers).get('Authorization') });
            return jsonResponse(WHOAMI_BODY);
        }).parseAsync(['node', 'modem', 'auth', 'login']);

        expect(events).toEqual(['open', 'prompt', 'verify', 'write']);
        expect(io.commands).toEqual([{ command: 'xdg-open', args: [LOGIN_URL] }]);
        expect(io.secretPrompts).toEqual(['Paste your Modem API key: ']);
        expect(requests).toEqual([{ url: WHOAMI_URL, authorization: `Bearer ${VALID_API_KEY}` }]);
        expect(JSON.parse(storedCredentialFile(io) ?? '')).toEqual({ api_key: VALID_API_KEY });
        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: true,
            data: {
                organization: { id: '1', name: 'Acme', slug: 'acme' },
                credential_path: CREDENTIAL_PATH,
            },
            meta: { operation_id: 'auth.login' },
        });
    });

    it('renders hostile organization identity controls as inert text', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, stdinIsTTY: true, secrets: [VALID_API_KEY] });
        const hostileIdentity = JSON.stringify({
            organization: { id: '1', name: 'Acme\u001B[2J', slug: 'acme\rspoofed' },
        });

        await loginCommand(io, async () => jsonResponse(hostileIdentity)).parseAsync(['node', 'modem', 'auth', 'login']);

        expect(io.stdout.join('')).toContain('Acme\\u001b[2J');
        expect(io.stdout.join('')).toContain('acme\\rspoofed');
        expect(io.stdout.join('')).not.toContain('\u001B');
    });

    it('--no-open prints the exact URL without invoking a browser and still prompts immediately', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, stdinIsTTY: true, secrets: [VALID_API_KEY] });

        await loginCommand(io, async () => jsonResponse(WHOAMI_BODY)).parseAsync(['node', 'modem', 'auth', 'login', '--no-open']);

        expect(io.commands).toEqual([]);
        expect(io.stderr.join('')).toContain(LOGIN_URL);
        expect(io.secretPrompts).toEqual(['Paste your Modem API key: ']);
    });

    it('bounds the browser opener to five seconds before continuing to the paste prompt', async () => {
        const baseIo = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, stdinIsTTY: true, secrets: [VALID_API_KEY] });
        let openerTimeoutMs: number | undefined;
        const io: TestCliIo = {
            ...baseIo,
            runCommand: async (_command, _args, options) => {
                openerTimeoutMs = options?.timeoutMs;
                return { code: null, stdout: '', stderr: '' };
            },
        };

        await loginCommand(io, async () => jsonResponse(WHOAMI_BODY)).parseAsync(['node', 'modem', 'auth', 'login']);

        expect(openerTimeoutMs).toBe(5_000);
        expect(io.secretPrompts).toEqual(['Paste your Modem API key: ']);
        expect(io.stderr.join('')).toContain(LOGIN_URL);
    });

    it('refuses a non-interactive terminal before opening, prompting, fetching, or writing', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, stdinIsTTY: false });
        let fetchCalls = 0;

        await expect(
            loginCommand(io, async () => {
                fetchCalls += 1;
                return jsonResponse(WHOAMI_BODY);
            }).parseAsync(['node', 'modem', 'auth', 'login']),
        ).rejects.toMatchObject({ code: 'CLI_LOGIN_NOT_INTERACTIVE', exitCode: 3 });

        expect(io.commands).toEqual([]);
        expect(io.secretPrompts).toEqual([]);
        expect(fetchCalls).toBe(0);
        expect(storedCredentialFile(io)).toBeUndefined();
    });

    it('requires HOME before opening, prompting, fetching, or writing', async () => {
        const io = createTestCliIo({ env: {}, stdinIsTTY: true, secrets: [VALID_API_KEY] });
        let fetchCalls = 0;

        await expect(
            loginCommand(io, async () => {
                fetchCalls += 1;
                return jsonResponse(WHOAMI_BODY);
            }).parseAsync(['node', 'modem', 'auth', 'login']),
        ).rejects.toMatchObject({ code: 'CLI_HOME_REQUIRED', exitCode: 1 });

        expect(io.commands).toEqual([]);
        expect(io.secretPrompts).toEqual([]);
        expect(fetchCalls).toBe(0);
        expect(io.files.size).toBe(0);
    });

    it('rejects JSONL before opening, prompting, fetching, or writing', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, stdinIsTTY: true, secrets: [VALID_API_KEY] });
        let fetchCalls = 0;

        await expect(
            loginCommand(io, async () => {
                fetchCalls += 1;
                return jsonResponse(WHOAMI_BODY);
            }).parseAsync(['node', 'modem', 'auth', 'login', '--format', 'jsonl']),
        ).rejects.toMatchObject({ code: 'CLI_JSONL_REQUIRES_RECORDS', exitCode: 3 });

        expect(io.commands).toEqual([]);
        expect(io.secretPrompts).toEqual([]);
        expect(fetchCalls).toBe(0);
        expect(storedCredentialFile(io)).toBeUndefined();
    });

    it('leaves an existing credential untouched when the trimmed paste is blank', async () => {
        const existingCredential = '{"api_key":"modem_working_key"}\n';
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: existingCredential },
            stdinIsTTY: true,
            secrets: ['   '],
        });
        let fetchCalls = 0;

        await expect(
            loginCommand(io, async () => {
                fetchCalls += 1;
                return jsonResponse(WHOAMI_BODY);
            }).parseAsync(['node', 'modem', 'auth', 'login', '--no-open', '--json']),
        ).rejects.toMatchObject({
            code: 'CLI_LOGIN_NO_KEY',
            exitCode: 3,
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login', '--no-open', '--format', 'json'] },
        });

        expect(fetchCalls).toBe(0);
        expect(storedCredentialFile(io)).toBe(existingCredential);
    });

    it('leaves an existing credential untouched when the pasted key is rejected', async () => {
        const existingCredential = '{"api_key":"modem_working_key"}\n';
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: existingCredential },
            stdinIsTTY: true,
            secrets: [VALID_API_KEY],
        });

        await expect(
            loginCommand(io, async () =>
                jsonResponse(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Invalid or expired API key' }), 401),
            ).parseAsync(['node', 'modem', 'auth', 'login', '--no-open', '--json']),
        ).rejects.toMatchObject({
            exitCode: 2,
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login', '--no-open', '--format', 'json'] },
        });

        expect(storedCredentialFile(io)).toBe(existingCredential);
    });

    it('leaves an existing credential untouched when the masked prompt is cancelled', async () => {
        const existingCredential = '{"api_key":"modem_working_key"}\n';
        const baseIo = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: existingCredential },
            stdinIsTTY: true,
        });
        const io: TestCliIo = {
            ...baseIo,
            promptSecret: async (prompt) => {
                baseIo.secretPrompts.push(prompt);
                throw new CliExit('Cancelled before any credential was stored', 3, { code: 'CLI_PROMPT_CANCELLED' });
            },
        };
        let fetchCalls = 0;

        await expect(
            loginCommand(io, async () => {
                fetchCalls += 1;
                return jsonResponse(WHOAMI_BODY);
            }).parseAsync(['node', 'modem', 'auth', 'login']),
        ).rejects.toMatchObject({ code: 'CLI_PROMPT_CANCELLED', exitCode: 3 });

        expect(fetchCalls).toBe(0);
        expect(storedCredentialFile(io)).toBe(existingCredential);
    });

    it('leaves an existing credential untouched when whoami returns an unrecognized shape', async () => {
        const existingCredential = '{"api_key":"modem_working_key"}\n';
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: existingCredential },
            stdinIsTTY: true,
            secrets: [VALID_API_KEY],
        });

        await expect(
            loginCommand(io, async () => jsonResponse(JSON.stringify({ organization: { id: '1' } }))).parseAsync([
                'node',
                'modem',
                'auth',
                'login',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_LOGIN_VERIFY_UNEXPECTED_RESPONSE' });

        expect(storedCredentialFile(io)).toBe(existingCredential);
    });

    it('silently overwrites an existing credential after successful verification', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: '{"api_key":"modem_old_key"}\n' },
            stdinIsTTY: true,
            secrets: [VALID_API_KEY],
        });

        await loginCommand(io, async () => jsonResponse(WHOAMI_BODY)).parseAsync(['node', 'modem', 'auth', 'login']);

        expect(JSON.parse(storedCredentialFile(io) ?? '')).toEqual({ api_key: VALID_API_KEY });
        expect(io.secretPrompts).toEqual(['Paste your Modem API key: ']);
        expect(io.stderr.join('')).not.toMatch(/overwrite|replace|existing/iu);
    });

    it.each([
        { name: 'default', arguments: [] },
        { name: 'json', arguments: ['--json'] },
        { name: 'pretty', arguments: ['--format', 'pretty'] },
    ])('never prints the secret in $name output', async ({ arguments: formatArguments }) => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, stdinIsTTY: true, secrets: [VALID_API_KEY] });

        await loginCommand(io, async () => jsonResponse(WHOAMI_BODY)).parseAsync(['node', 'modem', 'auth', 'login', ...formatArguments]);

        const output = `${io.stdout.join('')}\n${io.stderr.join('')}`;
        expect(output).not.toContain(VALID_API_KEY);
        expect(output).toContain('Acme');
        expect(output).toContain(CREDENTIAL_PATH);
    });

    it('redacts the pasted bearer from server errors and all command output', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME }, stdinIsTTY: true, secrets: [VALID_API_KEY] });
        const error = await loginCommand(io, async () =>
            jsonResponse(JSON.stringify({ code: 'REJECTED', message: `Rejected ${VALID_API_KEY}`, echoed: VALID_API_KEY }), 401),
        )
            .parseAsync(['node', 'modem', 'auth', 'login', '--json'])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toBeInstanceOf(CliExit);
        if (!(error instanceof CliExit)) throw new Error('Expected login failure to be a CliExit');
        const cliError = error;
        expect(cliError.message).not.toContain(VALID_API_KEY);
        expect(JSON.stringify(cliError.safeDetails)).not.toContain(VALID_API_KEY);
        expect(`${io.stdout.join('')}\n${io.stderr.join('')}`).not.toContain(VALID_API_KEY);
        expect(storedCredentialFile(io)).toBeUndefined();
    });

    it('reports the stored credential state when jq fails after login', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            stdinIsTTY: true,
            secrets: [VALID_API_KEY],
            runCommand: () => ({ code: 3, stdout: '', stderr: 'jq syntax error' }),
        });

        await expect(
            loginCommand(io, async () => jsonResponse(WHOAMI_BODY)).parseAsync(['node', 'modem', 'auth', 'login', '--jq', 'invalid(']),
        ).rejects.toMatchObject({
            code: 'CLI_JQ_FAILED',
            safeDetails: { jq_exit_code: 3, local_state_outcome: 'applied', credential_state: 'stored' },
        });
        expect(JSON.parse(storedCredentialFile(io) ?? '')).toEqual({ api_key: VALID_API_KEY });
    });
});

describe('modem auth logout', () => {
    it('deletes only the local file without reading metadata and always reports the fixed revoke URL', async () => {
        const baseIo = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: '{"api_key":"modem_key","base_url":"http://localhost:8787/v1/"}\n' },
        });
        let readCalls = 0;
        const io: TestCliIo = {
            ...baseIo,
            readFile: async (path) => {
                readCalls += 1;
                return baseIo.readFile(path);
            },
        };

        await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
            'node',
            'modem',
            'auth',
            'logout',
            '--json',
        ]);

        expect(readCalls).toBe(0);
        expect(storedCredentialFile(io)).toBeUndefined();
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            protocol_version: '1',
            ok: true,
            data: { removed: true, revoke_url: REVOKE_URL },
            meta: { operation_id: 'auth.logout' },
        });
    });

    it('rejects JSONL before deleting a credential', async () => {
        const existingCredential = '{"api_key":"modem_working_key"}\n';
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: existingCredential },
        });

        await expect(
            createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'auth',
                'logout',
                '--format',
                'jsonl',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_JSONL_REQUIRES_RECORDS', exitCode: 3 });

        expect(storedCredentialFile(io)).toBe(existingCredential);
    });

    it('reports the same fixed revoke URL when no local credential exists', async () => {
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME } });

        await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
            'node',
            'modem',
            'auth',
            'logout',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: true,
            data: { removed: false, revoke_url: REVOKE_URL },
            meta: { operation_id: 'auth.logout' },
        });
    });

    it('reports the absent credential state when jq fails after logout', async () => {
        const io = createTestCliIo({
            env: { HOME: TEST_CLI_HOME },
            files: { [CREDENTIAL_PATH]: '{"api_key":"modem_key"}\n' },
            runCommand: () => ({ code: 3, stdout: '', stderr: 'jq syntax error' }),
        });

        await expect(
            createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'auth',
                'logout',
                '--jq',
                'invalid(',
            ]),
        ).rejects.toMatchObject({
            code: 'CLI_JQ_FAILED',
            safeDetails: { jq_exit_code: 3, local_state_outcome: 'applied', credential_state: 'absent' },
        });
        expect(storedCredentialFile(io)).toBeUndefined();
    });
});
