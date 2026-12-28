import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCliWorld, type CliProcessOptions, type CliWorld, type RunningCli } from './cli-process.ts';

let world: CliWorld;
beforeEach(async () => {
    world = await createCliWorld();
});
afterEach(async () => {
    await world.close();
});

const WRITE = ['api', 'POST', '/topics', '--data', '{"name":"Slow exports"}'];

/** Starts the CLI and resolves once a request to `stalledPath`, which is never answered, has arrived. */
async function startStalled(argv: readonly string[], stalledPath: string, options: CliProcessOptions = {}): Promise<RunningCli> {
    const arrived = new Promise<void>((resolve) => {
        world.server.fake.failNext(stalledPath, () => {
            resolve();
            return new Promise<Response>(() => undefined);
        });
    });
    const running = world.start(argv, { ...options, env: { MODEM_API_KEY: world.server.fake.apiKey, ...options.env } });
    await arrived;
    return running;
}

describe('a signal while the built CLI waits', () => {
    it.each([
        ['SIGINT', 130],
        ['SIGTERM', 143],
    ] as const)('%s during a write reports the unknown outcome and its key, and exits %i', async (signal, exitCode) => {
        const running = await startStalled(WRITE, '/v1/topics');
        running.child.kill(signal);

        const result = await running.finished;

        expect(result.exitCode).toBe(exitCode);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_INTERRUPTED',
            details: {
                request_outcome: 'unknown',
                idempotency_key: world.server.fake.requestsTo('/v1/topics')[0]?.idempotencyKey,
            },
        });
        expect(result.stderr).toBe('');
    });

    it('removes the staged file of an interrupted export', async () => {
        const running = await startStalled(['api', 'GET', '/topics', '--output-file', 'topics.json'], '/v1/topics');
        expect(await readdir(world.project)).toHaveLength(1);
        running.child.kill('SIGINT');

        const result = await running.finished;

        expect(result.exitCode).toBe(130);
        expect(await readdir(world.project)).toEqual([]);
    });

    it('stops a status check that waits on a silent MCP server', async () => {
        const running = await startStalled(['status'], '/mcp');
        running.child.kill('SIGINT');

        expect((await running.finished).exitCode).toBe(130);
    });

    it('stops a sign-in whose endpoint does not answer', async () => {
        const running = await startStalled(['auth', 'login', '--email', 'a@example.com'], '/', { env: { MODEM_API_KEY: '' } });
        running.child.kill('SIGINT');

        expect((await running.finished).exitCode).toBe(130);
    });

    it('stops waiting for an answer nobody types', async () => {
        const running = world.start(['init', '--interactive'], { keepStdinOpen: true });
        await running.stderrContains('mail');
        running.child.kill('SIGINT');

        expect((await running.finished).exitCode).toBe(130);
    });

    /** Signs a person in, and leaves a sign-in the next command has to renew. */
    async function signInExpired(): Promise<void> {
        await world.run(['auth', 'login', '--email', 'ada@example.test', '--no-wait']);
        const signedIn = await world.run(['auth', 'login', '--resume', '--code', world.server.fake.approveClaim()]);
        expect(signedIn.exitCode).toBe(0);
        world.server.fake.expireAssertions();
    }

    it('stores a sign-in it was renewing before it ends', async () => {
        await signInExpired();
        const storedPath = path.join(world.home, '.modem', 'credentials.json');
        const before = await readFile(storedPath, 'utf8');
        let running: RunningCli | undefined;
        world.server.fake.onRequest = (request) => {
            if (request.path === '/agent/identity') running?.child.kill('SIGINT');
        };
        running = world.start(['topics', 'list']);

        const result = await running.finished;

        expect(result.exitCode).toBe(130);
        expect(await readFile(storedPath, 'utf8')).not.toBe(before);
        expect(await readdir(path.dirname(storedPath))).not.toContain('credentials.lock');
        expect(world.server.fake.requestsTo('/v1/topics')).toHaveLength(0);
        world.server.fake.onRequest = undefined;
        expect((await world.run(['auth', 'status'])).exitCode).toBe(0);
    });

    it('is ended by the second signal while it renews a sign-in the server does not answer for', async () => {
        await signInExpired();
        const running = await startStalled(['topics', 'list'], '/agent/identity', { env: { MODEM_API_KEY: '' } });
        const signalling = setInterval(() => running.child.kill('SIGINT'), 50);

        const result = await running.finished;
        clearInterval(signalling);

        expect(result).toMatchObject({ exitCode: null, signal: 'SIGINT', stdout: '' });
    });

    it('is ended by the second signal when the first cannot stop it', async () => {
        // A reader that takes nothing: the command cannot finish writing, so it cannot finish.
        world.server.fake.failNext('/v1/topics', () => Response.json({ text: 'x'.repeat(5_000_000) }));
        const running = world.start(['api', 'GET', '/topics'], { env: { MODEM_API_KEY: world.server.fake.apiKey } });
        await new Promise<void>((resolve) => {
            running.child.stdout.once('data', () => {
                running.child.stdout.pause();
                resolve();
            });
        });
        const ended = new Promise<NodeJS.Signals | null>((resolve) => running.child.once('exit', (_code, signal) => resolve(signal)));
        const signalling = setInterval(() => running.child.kill('SIGINT'), 50);

        expect(await ended).toBe('SIGINT');
        clearInterval(signalling);
        running.child.stdout.resume();
        await running.finished;
    });
});

describe('stdout that cannot take the result', () => {
    it.each([
        ['an applied write', 201, 'applied'],
        ['a write the server failed', 503, undefined],
    ])('reports %s and its key on stderr when stdout cannot be written', async (_name, status, outcome) => {
        await writeFile(path.join(world.project, 'readonly.txt'), '');
        world.server.fake.failNext('/v1/topics', () => Response.json({ id: 't1' }, { status }));

        const result = await world.run(WRITE, { env: { MODEM_API_KEY: world.server.fake.apiKey }, shell: '"$@" 1<readonly.txt' });

        expect(result.exitCode).toBe(1);
        const lines = result.stderr.trimEnd().split('\n');
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0] ?? '')).toMatchObject({
            ok: false,
            error: {
                code: 'CLI_OUTPUT_WRITE_FAILED',
                details: {
                    ...(outcome === undefined ? {} : { request_outcome: outcome }),
                    idempotency_key: world.server.fake.requestsTo('/v1/topics')[0]?.idempotencyKey,
                },
            },
        });
    });

    it('fails when the file behind stdout can take only part of the response', async () => {
        world.server.fake.failNext('/v1/topics', () => Response.json({ text: 'x'.repeat(3_000_000) }));

        const result = await world.run(['api', 'GET', '/topics'], {
            env: { MODEM_API_KEY: world.server.fake.apiKey },
            shell: 'ulimit -f 1; "$@" >out.json',
        });

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('CLI_OUTPUT_WRITE_FAILED');
        expect(result.stderr).not.toContain('    at ');
        expect((await readFile(path.join(world.project, 'out.json'))).byteLength).toBeLessThan(3_000_000);
    });

    it('stops reading pages once the reader of stdout has gone', async () => {
        let pages = 0;
        let running: RunningCli | undefined;
        const readerGone = new Promise<void>((resolve) => {
            world.server.fake.failNext(
                '/v1/topics',
                async () => {
                    pages += 1;
                    const page = pages;
                    if (page === 2) {
                        running?.child.stdout.once('close', resolve);
                        running?.child.stdout.destroy();
                        await readerGone;
                    }
                    return Response.json({ data: [{ id: `t${page}`, name: 'x' }], totalCount: 200, page, limit: 1 });
                },
                200,
            );
        });
        running = world.start(['topics', 'list', '--format', 'jsonl', '--limit', '1'], {
            env: { MODEM_API_KEY: world.server.fake.apiKey },
        });

        const result = await running.finished;

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('');
        expect(pages).toBeLessThan(10);
    });
});

describe('an exception nothing handles', () => {
    // A preloaded module that throws from an event handler, outside every promise the CLI awaits.
    const crashOnSignal = `data:text/javascript,${encodeURIComponent("process.on('SIGUSR2', () => { throw new Error('boom'); });")}`;

    it('is reported by the command in flight, with its key and without a stack trace', async () => {
        const running = await startStalled(WRITE, '/v1/topics', { env: { NODE_OPTIONS: `--import=${crashOnSignal}` } });
        running.child.kill('SIGUSR2');

        const result = await running.finished;

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_UNEXPECTED_FAILURE',
            details: { idempotency_key: world.server.fake.requestsTo('/v1/topics')[0]?.idempotencyKey },
        });
        expect(result.stderr).toBe('');
    });
});
