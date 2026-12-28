import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createCliWorld, type CliWorld } from './cli-process.ts';

let world: CliWorld;
beforeEach(async () => {
    world = await createCliWorld();
});
afterEach(async () => {
    await world.close();
});

// What a script or an agent relies on whichever command it runs, checked on the built binary.
describe('the output contract of the built CLI', () => {
    it('describes its own commands with no sign-in and no network', async () => {
        const list = await world.run(['commands', 'list']);
        const describeTopics = await world.run(['describe', 'topics', 'list']);

        expect(list.exitCode).toBe(0);
        expect(list.envelope().ok).toBe(true);
        expect(list.stdout).toContain('"topics"');
        expect(describeTopics.exitCode).toBe(0);
        expect(describeTopics.stdout).toContain('"limit"');
        expect(list.stderr + describeTopics.stderr).toBe('');
        expect(world.server.fake.requests).toHaveLength(0);
    });

    it('runs a resource command with only an API key in the environment', async () => {
        const result = await world.run(['topics', 'list'], { env: { MODEM_API_KEY: world.server.fake.apiKey } });

        expect(result.exitCode).toBe(0);
        expect(result.envelope().ok).toBe(true);
        expect(world.server.fake.requestsTo('/v1/topics')[0]?.authorization).toBe(`Bearer ${world.server.fake.apiKey}`);
        expect(result.stdout + result.stderr).not.toContain(world.server.fake.apiKey);
    });

    it('passes bytes that are not text through modem api unchanged, to a pipe, to a file and from stdin', async () => {
        const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x41]);
        const env = { MODEM_API_KEY: world.server.fake.apiKey };
        const contentType = 'application/octet-stream';
        world.server.fake.failNext('/v1/export', () => new Response(bytes, { headers: { 'content-type': contentType } }), 2);

        const piped = await world.run(['api', 'GET', '/export'], { env });
        const filed = await world.run(['api', 'GET', '/export', '--output-file', 'export.bin'], { env });
        const previewed = await world.run(
            ['api', 'POST', '/import', '--data', '-', '--header', `Content-Type: ${contentType}`, '--dry-run', '--json'],
            { stdin: bytes },
        );

        expect(piped.stdoutBytes).toEqual(bytes);
        expect(filed.exitCode).toBe(0);
        expect(await readFile(path.join(world.project, 'export.bin'))).toEqual(bytes);
        expect(JSON.parse(previewed.stdout)).toMatchObject({
            request: { body: { byte_count: 5, sha256: createHash('sha256').update(bytes).digest('hex') } },
        });
    });

    it('reports one failure with the same exit code as an envelope on a pipe and as text on stderr', async () => {
        const piped = await world.run(['topics', 'list']);
        const text = await world.run(['topics', 'list', '--format', 'text']);

        expect(piped.exitCode).toBe(2);
        expect(piped.stderr).toBe('');
        expect(piped.envelope()).toMatchObject({
            ok: false,
            error: { code: 'CLI_AUTH_REQUIRED' },
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });
        expect(text.exitCode).toBe(2);
        expect(text.stdout).toBe('');
        expect(text.stderr).toContain('code: CLI_AUTH_REQUIRED');
        expect(text.stderr).toContain('next: modem auth login');
    });

    it.each([
        [['topics', 'list', '--nope'], undefined, 3],
        [['topics', 'list'], 404, 4],
        [['topics', 'list'], 429, 5],
        [['topics', 'list'], 500, 1],
    ])('%j answered %s exits %i', async (argv, status, exitCode) => {
        if (status !== undefined) world.server.fake.failNext('/v1/topics', () => Response.json({ message: 'no' }, { status }), 10);

        const result = await world.run(argv, { env: { MODEM_API_KEY: world.server.fake.apiKey } });

        expect(result.exitCode).toBe(exitCode);
        expect(result.envelope().ok).toBe(false);
    });

    it('a reader that stops early (`| head`) is not a failure and prints no stack trace', async () => {
        const running = world.start(['commands', 'list']);
        running.child.stdout.destroy();

        const result = await running.finished;

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
    });
});
