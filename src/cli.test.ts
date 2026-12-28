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

describe('runModemCli: catalog independence', () => {
    it.each([['init'], ['status'], ['auth', 'status'], ['org', 'list'], ['mcp', 'tools'], ['ask', 'hi'], ['skill', 'status']])(
        '%j does not fetch the OpenAPI catalog',
        async (...argv) => {
            const harness = createCliHarness();

            await harness.run(...argv);

            expect(harness.fake.requestsTo('/v1/openapi.json')).toHaveLength(0);
        },
    );

    it('generated commands resolve the catalog from the configured API', async () => {
        const harness = createCliHarness();

        await harness.run('integrations', 'list');

        expect(harness.fake.requestsTo('/v1/openapi.json')).toHaveLength(1);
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
