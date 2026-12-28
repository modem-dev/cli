import { createEditedCatalogSpec, createTestSpecOperation } from './agent/test-catalog.ts';
import { runModemCli } from './cli.ts';
import { createCliHarness } from './testing/cli-harness.ts';

describe('runModemCli: the output contract', () => {
    it('emits one JSON envelope on stdout off a terminal, for success and for failure', async () => {
        const harness = createCliHarness();

        const success = await harness.run('auth', 'status');
        const failure = await harness.run('integrations', 'connect', 'umbrella');

        expect(JSON.parse(success.stdout)).toMatchObject({
            protocol_version: '1',
            ok: true,
            data: expect.any(Object),
            meta: { operation_id: 'auth.status' },
        });
        expect(success.stdout.trim().split('\n')).toHaveLength(1);
        expect(JSON.parse(failure.stdout)).toMatchObject({
            protocol_version: '1',
            ok: false,
            data: null,
            error: { code: 'CLI_INTEGRATION_NOT_FOUND', message: expect.any(String), retryable: false },
        });
        expect(failure.stderr).toBe('');
    });

    it('writes text on a terminal: results to stdout, failures to stderr with the next command', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true, stderrIsTTY: true } });

        const failure = await harness.run('auth', 'status');

        expect(failure.exitCode).toBe(2);
        expect(failure.stdout).toBe('');
        expect(failure.stderr).toBe(
            'error: No Modem credential is stored; run `modem auth login`\n  code: CLI_AUTH_REQUIRED\n  next: modem auth login\n',
        );
    });

    it('--json and --format override the terminal default in both directions', async () => {
        const terminal = createCliHarness({ io: { stdoutIsTTY: true } });
        const piped = createCliHarness();

        expect(JSON.parse((await terminal.run('auth', 'status', '--json')).stdout)).toMatchObject({ ok: true });
        expect((await terminal.run('auth', 'status', '--format', 'pretty')).stdout).toContain('{\n');
        expect((await piped.run('auth', 'status', '--format', 'text')).stdout).toBe(
            'Signed in as Ada Example <ada@example.test>\nOrganization: Acme (acme), role admin\n' +
                'To work in another organization, run: modem org switch\n',
        );
    });

    it('refuses jsonl for a command that returns one result', async () => {
        const result = await createCliHarness().run('auth', 'status', '--format', 'jsonl');

        expect(result.exitCode).toBe(3);
    });

    it.each([
        [['auth', 'status'], 'signed out', 2],
        [['bogus'], 'unknown command', 3],
        [['auth', 'logn'], 'unknown action', 3],
        [['mcp', 'describe', 'nope'], 'not found', 4],
    ])('maps %j (%s) to its documented exit code', async (argv, _name, exitCode) => {
        const harness = createCliHarness({ signedIn: argv[0] !== 'auth' || argv[1] !== 'status' });

        expect((await harness.run(...argv)).exitCode).toBe(exitCode);
    });

    it('maps a rate-limited API response to exit 5', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(
            '/v1/integrations',
            () => Response.json({ message: 'slow down' }, { status: 429, headers: { 'retry-after': '3' } }),
            10,
        );

        expect((await harness.run('integrations', 'list')).exitCode).toBe(5);
    });

    it('prints help and the version with exit 0', async () => {
        const harness = createCliHarness({ signedIn: false });

        const help = await harness.run('--help');
        const version = await harness.run('--version');

        expect(help.exitCode).toBe(0);
        expect(help.stdout).toContain('modem init');
        expect(help.stdout).toContain('Exit codes: 0 ok');
        expect(version.exitCode).toBe(0);
        expect(version.stdout).toMatch(/^\d+\.\d+\.\d+/u);
    });

    it('turns a usage error into a structured failure that names the help command', async () => {
        const result = await createCliHarness().run('integrations', 'connect');

        expect(result.exitCode).toBe(3);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_ARGUMENT_REQUIRED' },
            next_steps: [{ action: 'show_help', argv: ['modem', 'integrations', 'connect', '--help'] }],
        });
    });

    it('never throws: an unexpected internal error is one structured failure', async () => {
        const harness = createCliHarness();
        const broken = { ...harness.io, readFile: async () => Promise.reject(new RangeError('disk on fire')) };

        const exitCode = await runModemCli(['auth', 'status'], {
            io: broken,
            fetchImplementation: harness.fake.fetch,
            clock: harness.clock,
        });

        expect(exitCode).toBeGreaterThan(0);
        expect(JSON.parse(harness.io.stdout.join(''))).toMatchObject({ ok: false });
    });
});

describe('runModemCli: the command catalog', () => {
    it.each([
        [['--help']],
        [['commands', 'list']],
        [['describe', 'topics', 'list']],
        [['topics', 'list', '--help']],
        [['topics', 'url', '11111111-1111-4111-8111-111111111111', '--org', 'acme']],
    ])('%j resolves its command without a request or a cache file', async (argv) => {
        const harness = createCliHarness({ signedIn: false });

        await harness.run(...argv);

        expect(harness.fake.requests).toEqual([]);
        expect([...harness.io.files.keys()]).toEqual([]);
    });

    it('runs a generated command with only the requests that command makes', async () => {
        const harness = createCliHarness();

        const result = await harness.run('integrations', 'list');

        expect(result.exitCode).toBe(0);
        expect(harness.fake.requests.filter(({ path }) => path.startsWith('/v1/')).map(({ path }) => path)).toEqual(['/v1/integrations']);
    });
});

describe('runModemCli: MODEM_CATALOG_FILE', () => {
    const SPEC_PATH = '/work/openapi.json';

    /** Builds a harness whose override file holds `text`, or is missing when it is undefined. */
    function createOverrideHarness(text: string | undefined) {
        const files: Record<string, string> = text === undefined ? {} : { [SPEC_PATH]: text };
        return createCliHarness({ io: { env: { MODEM_CATALOG_FILE: SPEC_PATH }, files } });
    }

    it('builds the commands from the named spec instead of the bundled one', async () => {
        const { text } = createEditedCatalogSpec((document) => {
            document.paths = { '/widgets': { get: createTestSpecOperation('widgets.list', 'List widgets') } };
        });

        const result = await createOverrideHarness(text).run('commands', 'list');

        expect(result.data()).toEqual({ resources: [{ resource: 'widgets', summary: 'Work with Modem widgets', actions: ['list'] }] });
        expect(result.envelope().meta).toMatchObject({ catalog_source: 'local_file' });
    });

    it('fails with exit 3 when the file cannot be read, and never falls back to the bundled spec', async () => {
        const result = await createOverrideHarness(undefined).run('topics', 'list');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_CATALOG_FILE_INVALID',
            message: expect.stringContaining(SPEC_PATH),
            retryable: false,
        });
    });

    it.each([
        ['is not JSON', 'not json', 'is not valid JSON'],
        ['is not an OpenAPI document', '{"openapi":"3.1.1"}', 'paths'],
        [
            'carries a schema that cannot be compiled',
            createEditedCatalogSpec((document) => {
                document.paths['/widgets'] = {
                    post: {
                        ...createTestSpecOperation('widgets.create', 'Create a widget'),
                        requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Missing' } } } },
                    },
                };
            }).text,
            '#/components/schemas/Missing',
        ],
    ])('fails with exit 1 when the file %s, naming the file and the reason', async (_name, text, reason) => {
        const result = await createOverrideHarness(text).run('topics', 'list');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_CATALOG_INVALID',
            message: expect.stringContaining(SPEC_PATH),
            details: { path: SPEC_PATH, reason: expect.stringContaining(reason) },
        });
    });

    it.each([[['commands', 'list']], [['describe', 'topics', 'list']], [['people', 'list']], [['integrations', 'list']]])(
        '%j reports an unreadable file and why',
        async (argv) => {
            const result = await createOverrideHarness(undefined).run(...argv);

            expect(result.exitCode).toBe(3);
            expect(result.envelope().error).toMatchObject({
                code: 'CLI_CATALOG_FILE_INVALID',
                details: { path: SPEC_PATH, reason: expect.stringContaining('missing') },
            });
        },
    );

    it.each([['not json'], [undefined]])('still runs the commands that need no catalog when the file holds %j', async (text) => {
        const harness = createOverrideHarness(text);

        const version = await harness.run('--version');
        const help = await harness.run('--help');
        const status = await harness.run('auth', 'status');
        const url = await harness.run('topics', 'url', '11111111-1111-4111-8111-111111111111', '--org', 'acme');
        const typo = await harness.run('auth', 'stauts');

        expect([version, help, status, url].map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0]);
        expect(help.stdout).toContain(`The generated commands are missing.`);
        expect(help.stdout).toContain(SPEC_PATH);
        expect(typo.envelope().error?.code).toBe('CLI_COMMAND_ACTION_UNKNOWN');
    });
});

describe('runModemCli: secrets', () => {
    it('keeps tokens, the assertion and the claim token out of every stream across a whole session', async () => {
        const harness = createCliHarness({ signedIn: false });
        harness.fake.autoApproveClaims = true;

        const outputs = [
            await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait'),
            await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK'),
            await harness.run('auth', 'status'),
            await harness.run('status'),
            await harness.run('integrations', 'list'),
            await harness.run('mcp', 'tools'),
            await harness.run('ask', 'hello'),
            await harness.run('api', 'GET', '/whoami'),
            await harness.run('auth', 'logout'),
        ];

        const everything = outputs.map((output) => output.stdout + output.stderr).join('\n');
        expect(everything).not.toMatch(/fake_signature|fake_assertion|fake_refresh_token|cat_claim_/u);
        expect(outputs.map((output) => output.exitCode)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    });

    it('redacts a token the API echoes back in a response body', async () => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (request.path === '/v1/topics') {
                const token = request.authorization?.replace('Bearer ', '') ?? '';
                harness.fake.failNext('/v1/topics', () =>
                    Response.json({ data: [{ id: 't', note: `leak ${token}` }], totalCount: 1, page: 1, limit: 20 }),
                );
            }
        };

        const result = await harness.run('topics', 'list');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('fake_access_token');
    });
});

describe('usage failures', () => {
    it.each([
        [['nope'], 'CLI_COMMAND_UNKNOWN', ['modem', '--help']],
        [['topics', 'list', '--nope'], 'CLI_OPTION_UNKNOWN', ['modem', 'topics', 'list', '--help']],
        [['status', 'extra'], 'CLI_ARGUMENTS_EXCESS', ['modem', 'status', '--help']],
        [['ask', 'q', '--timeout'], 'CLI_OPTION_VALUE_REQUIRED', ['modem', 'ask', '--help']],
        [['ask', 'q', '--timeout', 'soon'], 'CLI_ARGUMENT_INVALID', ['modem', 'ask', '--help']],
        [['status', '--format', 'xml'], 'CLI_ARGUMENT_INVALID', ['modem', 'status', '--help']],
        [['mcp', 'install', '--host', 'cursor'], 'CLI_OPTION_REQUIRED', ['modem', 'mcp', 'install', '--help']],
        [['mcp', 'describe'], 'CLI_ARGUMENT_REQUIRED', ['modem', 'mcp', 'describe', '--help']],
    ])('%j exits 3 with %s and the help of that command, sending nothing', async (argv, code, helpArgv) => {
        const harness = createCliHarness();

        const result = await harness.run(...argv);

        expect(result.exitCode).toBe(3);
        expect(result.envelope()).toMatchObject({ ok: false, error: { code, retryable: false }, next_steps: [{ argv: helpArgv }] });
        expect(harness.fake.requests).toHaveLength(0);
        expect((await harness.run(...helpArgv.slice(1))).exitCode).toBe(0);
    });

    it('counts surplus arguments without repeating them, because they can hold secrets', async () => {
        const result = await createCliHarness().run('status', 'one: 1', 'two\nlines');

        expect(result.envelope().error?.message).toBe("too many arguments for 'status'. Expected 0 arguments but got 2.");
    });

    it('refuses --json with another --format, and accepts it with the same one', async () => {
        const harness = createCliHarness();

        const conflict = await harness.run('status', '--json', '--format', 'text');

        expect(conflict.exitCode).toBe(3);
        expect(conflict.envelope().error?.code).toBe('CLI_OUTPUT_FORMAT_CONFLICT');
        expect((await harness.run('status', '--json', '--format', 'json')).exitCode).toBe(0);
    });

    it.each(['auth', 'org', 'mcp', 'profile', 'skill', 'integrations'])('bare `modem %s` prints its help and exits 0', async (group) => {
        const harness = createCliHarness();

        const result = await harness.run(group);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`Usage: modem ${group}`);
        expect(harness.fake.requests).toHaveLength(0);
    });
});

describe('runModemCli: without a home directory', () => {
    /** No `HOME`, and an account the system records no home directory for. */
    function createHomelessHarness(env: Record<string, string> = {}) {
        return createCliHarness({ signedIn: false, io: { env: { HOME: undefined, ...env } } });
    }

    it.each([[['--version']], [['--help']], [['auth', 'login', '--help']], [['commands', 'list']], [['describe', 'topics', 'list']]])(
        'runs `modem %j`, which needs nothing stored',
        async (argv) => {
            expect((await createHomelessHarness().run(...argv)).exitCode).toBe(0);
        },
    );

    it('authenticates with MODEM_API_KEY', async () => {
        const harness = createHomelessHarness({ MODEM_API_KEY: 'modem_fake_ci_key' });

        expect((await harness.run('auth', 'status')).data()).toMatchObject({ credential: { kind: 'api_key' } });
        expect((await harness.run('topics', 'list')).exitCode).toBe(0);
    });

    it.each([
        [['auth', 'status']],
        [['auth', 'login', '--email', 'ada@example.test', '--force', '--no-wait']],
        [['auth', 'logout']],
        [['--profile', 'local', 'auth', 'status']],
        [['profile', 'add', 'local']],
    ])('fails `modem %j`, which reads or stores a sign-in, before sending anything', async (argv) => {
        const harness = createHomelessHarness();

        const result = await harness.run(...argv);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_HOME_REQUIRED' });
        expect(harness.fake.requests).toEqual([]);
    });

    it('stores the sign-in in the account’s own home directory when only HOME is missing', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { HOME: undefined }, accountHome: '/users/ada' } });
        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait');

        expect((await harness.run('auth', 'login', '--resume', '--code', harness.fake.approveClaim())).exitCode).toBe(0);

        expect([...harness.io.files.keys()]).toEqual(['/users/ada/.modem/credentials.json']);
    });
});
