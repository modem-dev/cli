import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { loadAgentCommandDefinitions } from './agent/openapi-command-catalog.ts';
import { createProcessCliIo } from './output/cli-output.ts';
import { createModemCliCommand } from './program.ts';

interface ModemBinResult {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
}

/** The checkout's committed spec, pinned so spawned binaries resolve a catalog without the network. */
const COMMITTED_SPEC_PATH = path.resolve(import.meta.dirname, '../openapi/openapi.json');

const helpCommandGroups = [
    'auth',
    'skill',
    'commands',
    ...new Set(
        loadAgentCommandDefinitions()
            .filter(({ action }) => action !== undefined)
            .map(({ resource }) => resource),
    ),
];
const packageMetadataSchema = z.object({ version: z.string() });
const outputFileReceiptSchema = z
    .object({
        path: z.string(),
        format: z.string(),
        byte_count: z.number(),
        sha256: z.string(),
        automatic: z.boolean(),
    })
    .strict();
const automaticArtifactSchema = z.object({
    path: z.string(),
    format: z.literal('json'),
    byte_count: z.number(),
    sha256: z.string(),
    automatic: z.literal(true),
});
const exitCodeSchema = z.number();
const discoveryIndexSchema = z.object({
    ok: z.literal(true),
    data: z.object({ resources: z.array(z.object({ resource: z.string(), actions: z.array(z.string()) })) }),
    meta: z.looseObject({ catalog_source: z.literal('local_file') }),
});

describe('modem bin', () => {
    it('runs the actual bin help without an API key', async () => {
        const result = await runModemBin(['--help']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Usage: modem');
        expect(result.stdout).toContain('modem topics list --input');
        expect(result.stdout).toContain(
            'Machine-readable discovery (preferred for agents and scripts):\n' +
                '  modem commands list\n' +
                '  modem describe <resource> <action>\n' +
                '  modem mcp tools',
        );
        expect(result.stdout).toContain('auth');
        expect(result.stdout).not.toMatch(/^\s+artifact(?:\s|$)/mu);
        expect(result.stdout).not.toContain('help [command]');
        // One informative line, not the bare summary and not the multi-paragraph description.
        const identifyLine = result.stdout
            .split('\n')
            .find((line) => line.includes('identify [options]'))
            ?.trim();
        expect(identifyLine).toMatch(/^identify \[options\]\s+Link external records to people and companies$/u);
        expect(result.stdout).not.toContain('Modem owns all matching.');
        expect(result.stdout).not.toContain('**Person**');
        expect(result.stderr).toBe('');
    });

    it('reads the published package version for the actual bin', async () => {
        const packageMetadata = packageMetadataSchema.parse(
            JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')),
        );
        const result = await runModemBin(['--version']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(`${packageMetadata.version}\n`);
        expect(result.stderr).toBe('');
    });

    it.each(helpCommandGroups)('prints %s help only through the suffix --help option', async (group) => {
        const result = await runModemBin([group, '--help']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`Usage: modem ${group}`);
        expect(result.stdout).not.toContain('help [command]');
        expect(result.stderr).toBe('');
    });

    it.each(['auth', 'topics'])('keeps the bare %s group overview', async (group) => {
        const result = await runModemBin([group]);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`Usage: modem ${group}`);
        expect(result.stderr).toBe('');
    });

    it.each([
        { command: 'modem help', argv: ['help'] },
        { command: 'modem help topics', argv: ['help', 'topics'] },
        { command: 'modem topics help', argv: ['topics', 'help'] },
        { command: 'modem help topics list', argv: ['help', 'topics', 'list'] },
        { command: 'modem topics help list', argv: ['topics', 'help', 'list'] },
    ])('rejects the positional help form: $command', async ({ argv }) => {
        const result = await runModemBin(argv);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            protocol_version: '1',
            ok: false,
            data: null,
            error: { code: 'CLI_USAGE_ERROR', message: 'Positional help is not supported; append --help to the command path' },
        });
        expect(result.stderr).toBe('');
    });

    it('returns the canonical suffix help argv when positional help requests structured output', async () => {
        const result = await runModemBin(['help', 'topics', 'list', '--json']);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            error: { code: 'CLI_USAGE_ERROR' },
            next_steps: [{ action: 'show_help', argv: ['modem', 'topics', 'list', '--json', '--help'] }],
        });
        expect(result.stderr).toBe('');
    });

    it('prints nested action help by appending --help to the ordinary command path', async () => {
        const result = await runModemBin(['topics', 'list', '--help']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Usage: modem topics list');
        expect(result.stdout).toContain('--jq <expression>');
        expect(result.stdout).toMatch(/full successful command output/u);
        expect(result.stdout).toMatch(/do\s+not\s+commit\s+blindly/u);
        expect(result.stdout).not.toContain('--fields');
        expect(result.stderr).toBe('');
    });

    it.each([
        ['commands', 'list', '--help'],
        ['describe', '--help'],
        ['auth', 'logout', '--help'],
        ['skill', 'status', '--help'],
        ['topics', 'url', '--help'],
    ])('advertises jq on standard success output: modem %s', async (...argv) => {
        const result = await runModemBin(argv);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('--jq <expression>');
        expect(result.stdout).not.toContain('--fields');
        expect(result.stderr).toBe('');
    });

    it('keeps jq off native raw API output', async () => {
        const result = await runModemBin(['api', '--help']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('--jq');
        expect(result.stdout).toMatch(/do\s+not\s+commit\s+blindly/u);
        expect(result.stderr).toBe('');
    });

    it('lists and describes commands against the committed snapshot of the live spec', async () => {
        // Regression: the live spec gained `POST /topics/{topicId}/archive`, which collided with the
        // hand-written `topics archive` shortcut and failed both of these with CLI_CATALOG_INVALID.
        const listResult = await runModemBin(['commands', 'list']);
        const listing = discoveryIndexSchema.parse(JSON.parse(listResult.stdout));
        expect(listResult.exitCode).toBe(0);
        expect(listing.meta).not.toHaveProperty('excluded_operations');
        expect(listing.data.resources.find(({ resource }) => resource === 'topics')?.actions).toEqual(
            expect.arrayContaining(['list', 'update', 'archive']),
        );

        const describeResult = await runModemBin(['describe', 'topics', 'list']);
        expect(describeResult.exitCode).toBe(0);
        expect(JSON.parse(describeResult.stdout)).toMatchObject({ ok: true, data: { command: 'topics list' } });
    });

    it('advertises commands list from the commands group help', async () => {
        const result = await runModemBin(['commands', '--help']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('list [options] [resource]');
        expect(result.stderr).toBe('');
    });

    it('explains noun-first routing for an unknown root command', async () => {
        const result = await runModemBin(['list', 'artifact']);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            error: { code: 'CLI_COMMAND_UNKNOWN', message: expect.stringContaining('Unknown command: list') },
            next_steps: [{ action: 'show_help', argv: ['modem', '--help'] }],
        });
        expect(result.stderr).toBe('');
    });

    it('rejects the removed artifact command at the root', async () => {
        const result = await runModemBin(['artifact', 'read', '/tmp/result.json']);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            error: { code: 'CLI_COMMAND_UNKNOWN', message: expect.stringContaining('Unknown command: artifact') },
            next_steps: [{ action: 'show_help', argv: ['modem', '--help'] }],
        });
        expect(result.stderr).toBe('');
    });

    it('externalizes a successful envelope through the actual bin', async () => {
        const isolatedHome = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-success-'));
        const cacheHome = path.join(isolatedHome, 'cache');
        try {
            const result = await runModemBinWithEnvironment(['commands', 'list'], {
                HOME: isolatedHome,
                XDG_CACHE_HOME: cacheHome,
                MODEM_CATALOG_FILE: COMMITTED_SPEC_PATH,
                MODEM_OUTPUT_BUDGET_BYTES: '1',
            });
            const receiptEnvelope = z
                .object({
                    ok: z.literal(true),
                    data: z.object({ artifact: automaticArtifactSchema }),
                    meta: z.object({ externalized: z.literal(true) }),
                })
                .parse(JSON.parse(result.stdout));
            const { artifact } = receiptEnvelope.data;
            const storedOutput = await readFile(artifact.path, 'utf8');

            expect(result.exitCode).toBe(0);
            expect(artifact.path.startsWith(path.join(cacheHome, 'modem', 'artifacts'))).toBe(true);
            expect((await stat(artifact.path)).mode & 0o777).toBe(0o600);
            expect(artifact.byte_count).toBe(Buffer.byteLength(storedOutput));
            expect(artifact.sha256).toBe(createHash('sha256').update(storedOutput).digest('hex'));
            expect(JSON.parse(storedOutput)).toMatchObject({
                ok: true,
                data: { resources: expect.any(Array) },
            });
            expect(result.stderr).toBe('');
        } finally {
            await rm(isolatedHome, { recursive: true, force: true });
        }
    });

    it('externalizes a parser failure through the actual bin without changing its exit status', async () => {
        const isolatedHome = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-failure-'));
        const cacheHome = path.join(isolatedHome, 'cache');
        try {
            const result = await runModemBinWithEnvironment(['unknown-command'], {
                HOME: isolatedHome,
                XDG_CACHE_HOME: cacheHome,
                MODEM_CATALOG_FILE: COMMITTED_SPEC_PATH,
                MODEM_OUTPUT_BUDGET_BYTES: '1',
            });
            const emittedEnvelope = z
                .object({
                    ok: z.literal(false),
                    data: z.null(),
                    error: z.object({
                        code: z.literal('CLI_COMMAND_UNKNOWN'),
                        details: z.object({ artifact: automaticArtifactSchema }),
                    }),
                })
                .parse(JSON.parse(result.stdout));
            const { artifact } = emittedEnvelope.error.details;
            const storedOutput = await readFile(artifact.path, 'utf8');

            expect(result.exitCode).toBe(3);
            expect(artifact.path.startsWith(path.join(cacheHome, 'modem', 'artifacts'))).toBe(true);
            expect((await stat(artifact.path)).mode & 0o777).toBe(0o600);
            expect(artifact.byte_count).toBe(Buffer.byteLength(storedOutput));
            expect(artifact.sha256).toBe(createHash('sha256').update(storedOutput).digest('hex'));
            expect(JSON.parse(storedOutput)).toMatchObject({
                ok: false,
                data: null,
                error: { code: 'CLI_COMMAND_UNKNOWN', details: { candidates: expect.any(Array) } },
            });
            expect(result.stderr).toBe('');
        } finally {
            await rm(isolatedHome, { recursive: true, force: true });
        }
    });

    it('keeps network-free commands working through the actual bin when no catalog resolves', async () => {
        const isolatedHome = await mkdtemp(path.join(tmpdir(), 'modem-cli-no-catalog-'));
        const cacheHome = path.join(isolatedHome, 'cache');
        try {
            // A recorded failure inside the 60-second backoff window is the portable, offline way to
            // reach the no-catalog state: the CLI stays off the network, and with no cached artifact
            // beside this metadata there is nothing to serve. The directories are 0700 because the
            // resolver refuses a cache any other local user could have prepared.
            await mkdir(path.join(cacheHome, 'modem', 'catalog'), { recursive: true, mode: 0o700 });
            await writeFile(
                path.join(cacheHome, 'modem', 'catalog', 'openapi.meta.json'),
                JSON.stringify({ url: 'https://api.modem.dev/v1/openapi.json', last_failure_at: new Date().toISOString() }),
                { mode: 0o600 },
            );
            const environment = { HOME: isolatedHome, XDG_CACHE_HOME: cacheHome, MODEM_CATALOG_FILE: '' };

            const version = await runModemBinWithEnvironment(['--version'], environment);
            const authHelp = await runModemBinWithEnvironment(['auth', 'login', '--help'], environment);
            const topicUrl = await runModemBinWithEnvironment(
                ['topics', 'url', '11111111-1111-4111-8111-111111111111', '--org', 'tri', '--json'],
                environment,
            );
            const generatedCommand = await runModemBinWithEnvironment(['topics', 'list'], environment);

            expect(version.exitCode).toBe(0);
            expect(authHelp.exitCode).toBe(0);
            // `topics url` derives its link from arguments alone, so losing the catalog must not lose it.
            expect(topicUrl.exitCode).toBe(0);
            expect(JSON.parse(topicUrl.stdout)).toMatchObject({
                ok: true,
                data: { dashboard_url: 'https://app.modem.dev/tri/topics/11111111-1111-4111-8111-111111111111' },
            });
            // A generated action is absent rather than misspelled, so routing reports the catalog failure.
            expect(generatedCommand.exitCode).toBe(1);
            expect(JSON.parse(generatedCommand.stdout)).toMatchObject({
                ok: false,
                error: { code: 'CLI_CATALOG_UNAVAILABLE', retryable: true, details: { attempted_command: 'list' } },
            });
            expect(await readdir(path.join(cacheHome, 'modem', 'catalog'))).toEqual(['openapi.meta.json']);
        } finally {
            await rm(isolatedHome, { recursive: true, force: true });
        }
    });

    it.each([
        { argv: ['auth', 'logn'], expected: 'Unknown auth action: logn' },
        { argv: ['topics', 'lits'], expected: 'Unknown topics action: lits' },
        { argv: ['commands', 'topics'], expected: 'Unknown commands action: topics' },
    ])('points an unknown group action to that group help: $expected', async ({ argv, expected }) => {
        const result = await runModemBin(argv);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            error: { code: 'CLI_COMMAND_ACTION_UNKNOWN', message: expect.stringContaining(expected) },
            next_steps: [{ action: 'show_help', argv: ['modem', argv[0], '--help'] }],
        });
        expect(result.stderr).toBe('');
    });

    it('returns leaf help for a structured parser failure', async () => {
        const result = await runModemBin(['topics', 'list', '--unknown-option', '--json']);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            error: { code: 'CLI_OPTION_UNKNOWN' },
            next_steps: [{ action: 'show_help', argv: ['modem', 'topics', 'list', '--help'] }],
        });
        expect(result.stderr).toBe('');
    });

    it('rejects redundant JSONL pagination with a standard failure before streaming starts', async () => {
        const result = await runModemBin(['topics', 'list', '--all', '--format', 'jsonl']);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            ok: false,
            error: { code: 'CLI_JSONL_PAGINATION_CONFLICT' },
        });
        expect(result.stderr).toBe('');
    });

    it('labels schema-required input in command help', async () => {
        const result = await runModemBin(['groups', 'list', '--help']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toMatch(/query input\s+\(required\)/u);
        expect(result.stderr).toBe('');
    });

    it('distinguishes raw byte-oriented data from schema-known input and names plural wrappers in api help', async () => {
        const result = await runModemBin(['api', '--help']);

        expect(result.exitCode).toBe(0);
        // Collapse help line-wrapping so phrase assertions do not depend on terminal width.
        const help = result.stdout.replace(/\s+/gu, ' ');
        // Raw --data is byte-oriented and called out as distinct from generated --input.
        expect(help).toContain('sent without schema validation or wrapping');
        expect(help).toContain('--input is a schema-known JSON object');
        // Plural wrappers are explicit and no singular wrapping is implied.
        expect(help).toContain('plural wrappers such as');
        expect(help).toContain('never wraps or unwraps a singular form');
        expect(result.stderr).toBe('');
    });

    it('renders field-level schema failures in the default structured envelope', async () => {
        const result = await runModemBin([
            'topics',
            'update',
            '11111111-1111-4111-8111-111111111111',
            '--input',
            '{"priority":"urgent"}',
            '--dry-run',
        ]);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            error: {
                code: 'CLI_INPUT_VALIDATION_FAILED',
                details: {
                    field_issues: [expect.objectContaining({ path: '/priority', message: expect.stringContaining('"high"') })],
                },
            },
        });
        expect(result.stderr).toBe('');
    });

    it('keeps the full identify description on the command help page', async () => {
        const result = await runModemBin(['identify', '--help']);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Idempotently link external platform records');
        expect(result.stdout).toMatch(/Modem owns all\s+matching\./u);
        expect(result.stderr).toBe('');
    });

    it('emits one machine-readable usage failure without Commander prose', async () => {
        const result = await runModemBin(['api', '--format', 'json']);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            protocol_version: '1',
            ok: false,
            data: null,
            error: { code: 'CLI_ARGUMENT_REQUIRED', retryable: false, details: {} },
            meta: {},
        });
        expect(result.stdout.trim().split('\n')).toHaveLength(1);
        expect(result.stderr).toBe('');
    });

    it('emits structured validation failures and argv-array recovery through the actual bin', async () => {
        const result = await runModemBin(['topics', 'update', 'topic-1', '--input', '{"priority":"urgent"}', '--format', 'json']);

        expect(result.exitCode).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
            ok: false,
            error: {
                code: 'CLI_INPUT_VALIDATION_FAILED',
                details: { field_issues: expect.arrayContaining([expect.objectContaining({ path: '/priority' })]) },
            },
            next_steps: [{ action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'update'] }],
        });
        expect(result.stderr).toBe('');
    });

    it('creates secure real output files and refuses existing files and symlinks with injected fetch', async () => {
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'modem-cli-output-'));
        const freshPath = path.join(temporaryDirectory, 'fresh.json');
        const existingPath = path.join(temporaryDirectory, 'existing.json');
        const symlinkPath = path.join(temporaryDirectory, 'linked.json');
        const originalHome = process.env.HOME;
        const originalApiKey = process.env.MODEM_API_KEY;
        await writeFile(existingPath, 'keep-me');
        await symlink(existingPath, symlinkPath);
        process.env.HOME = temporaryDirectory;
        process.env.MODEM_API_KEY = 'modem_test_key';

        const stdout: string[] = [];
        const stderr: string[] = [];
        const processIo = createProcessCliIo(() => undefined);
        const io = {
            ...processIo,
            writeStdout: (text: string) => stdout.push(text),
            writeStderr: (text: string) => stderr.push(text),
        };
        let fetchCalls = 0;
        const createCommand = () =>
            createModemCliCommand({
                io,
                fetchImplementation: async () => {
                    fetchCalls += 1;
                    return Response.json({ created: true });
                },
            });

        try {
            await createCommand().parseAsync(['node', 'modem', 'api', 'GET', '/topics', '--output-file', freshPath, '--format', 'json']);
            const rawApiReceipt = JSON.parse(stdout.join(''));
            const receipt = outputFileReceiptSchema.parse(rawApiReceipt);
            expect(receipt.path).toBe(freshPath);
            expect(receipt.sha256).toBe(createHash('sha256').update('{"created":true}').digest('hex'));
            expect(rawApiReceipt).not.toHaveProperty('protocol_version');
            expect(await readFile(freshPath, 'utf8')).toBe('{"created":true}');
            expect((await stat(freshPath)).mode & 0o777).toBe(0o600);

            await expect(
                createCommand().parseAsync(['node', 'modem', 'api', 'GET', '/topics', '--output-file', existingPath, '--format', 'json']),
            ).rejects.toMatchObject({ code: 'CLI_OUTPUT_EXISTS' });
            expect(await readFile(existingPath, 'utf8')).toBe('keep-me');

            await expect(
                createCommand().parseAsync(['node', 'modem', 'api', 'GET', '/topics', '--output-file', symlinkPath, '--format', 'json']),
            ).rejects.toMatchObject({ code: 'CLI_OUTPUT_SYMLINK_REJECTED' });
            expect((await lstat(symlinkPath)).isSymbolicLink()).toBe(true);
            expect(fetchCalls).toBe(1);
            expect(stderr).toEqual([]);
        } finally {
            if (originalHome === undefined) delete process.env.HOME;
            else process.env.HOME = originalHome;
            if (originalApiKey === undefined) delete process.env.MODEM_API_KEY;
            else process.env.MODEM_API_KEY = originalApiKey;
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });
});

/** Runs the workspace CLI with an isolated home so tests cannot read a developer's real credential. */
async function runModemBin(arguments_: readonly string[]): Promise<ModemBinResult> {
    const isolatedHome = await mkdtemp(path.join(tmpdir(), 'modem-cli-bin-home-'));
    try {
        // Pinning the committed spec keeps spawned-binary assertions deterministic and off the network.
        return await runModemBinWithEnvironment(arguments_, { HOME: isolatedHome, MODEM_CATALOG_FILE: COMMITTED_SPEC_PATH });
    } finally {
        await rm(isolatedHome, { recursive: true, force: true });
    }
}

/** Runs the workspace CLI with caller-owned environment paths so tests can inspect resulting files. */
async function runModemBinWithEnvironment(
    arguments_: readonly string[],
    environment: Readonly<Record<string, string>>,
): Promise<ModemBinResult> {
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            ['bin/modem.js', ...arguments_],
            {
                cwd: new URL('..', import.meta.url),
                env: { ...process.env, ...environment },
            },
            (error, stdout, stderr) => {
                if (error === null) {
                    resolve({ exitCode: 0, stdout, stderr });
                    return;
                }
                const exitCodeResult = exitCodeSchema.safeParse(error.code);
                if (!exitCodeResult.success) {
                    reject(error);
                    return;
                }
                resolve({ exitCode: exitCodeResult.data, stdout, stderr });
            },
        );
    });
}
