import { runModemCli } from './cli.ts';
import { CliExit } from './core/cli-errors.ts';
import type { CliIo } from './core/cli-io.ts';
import { createOutputClosed } from './core/interruption.ts';
import { createAuthenticatedTestCliIo, TEST_CLI_CREDENTIAL_PATH } from './core/test-cli-io.ts';
import { createCliHarness } from './testing/cli-harness.ts';
import { FakeModem } from './testing/fake-modem.ts';

const WRITE = ['api', 'POST', '/topics', '--data', '{"name":"Slow exports"}'];
const GENERATED_WRITE = ['topics', 'update', '11111111-1111-4111-8111-111111111111', '--input', '{"priority":"high"}'];
const outputFailure = new CliExit('The command output could not be written (EIO)', 1, { code: 'CLI_OUTPUT_WRITE_FAILED' });

describe('an interrupted command', () => {
    it.each([
        ['SIGINT', 'a raw write', 130, WRITE],
        ['SIGTERM', 'a raw write', 143, WRITE],
        ['SIGINT', 'a generated write', 130, GENERATED_WRITE],
        ['SIGTERM', 'a generated write', 143, GENERATED_WRITE],
    ] as const)('%s during %s reports the key it was sent with and exits %i', async (signal, _name, exitCode, argv) => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (request.path.startsWith('/v1/topics')) harness.io.interrupt(signal);
        };

        const result = await harness.run(...argv);

        expect(result.exitCode).toBe(exitCode);
        const [sent] = harness.fake.requestsTo('/v1/topics');
        expect(sent?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/u);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_INTERRUPTED',
            retryable: true,
            details: { request_outcome: 'unknown', idempotency_key: sent?.idempotencyKey },
        });
    });

    it('discards the output file it had reserved', async () => {
        const harness = createCliHarness();
        const { stageFile } = harness.io;
        const steps: string[] = [];
        Object.assign(harness.io, {
            stageFile: async (filePath: string) => {
                steps.push('stage');
                return { ...(await stageFile(filePath)), discard: async () => steps.push('discard') };
            },
        });
        harness.fake.onRequest = (request) => {
            if (request.path === '/v1/topics') harness.io.interrupt();
        };

        const result = await harness.run('api', 'GET', '/topics', '--output-file', 'topics.json');

        expect(result.exitCode).toBe(130);
        expect(steps).toEqual(['stage', 'discard']);
        expect(harness.io.files.has('/workspace/topics.json')).toBe(false);
    });

    it('stops reading pages', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(
            '/v1/topics',
            () => {
                if (harness.fake.requestsTo('/v1/topics').length === 2) harness.io.interrupt();
                return Response.json({
                    data: [{ id: 't' }],
                    totalCount: 200,
                    page: harness.fake.requestsTo('/v1/topics').length,
                    limit: 1,
                });
            },
            200,
        );

        const result = await harness.run('topics', 'list', '--all', '--limit', '1', '--json');

        expect(result.exitCode).toBe(130);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_INTERRUPTED' });
        expect(harness.fake.requestsTo('/v1/topics')).toHaveLength(2);
    });

    it('stores a sign-in that was being renewed before it ends, and sends nothing with it', async () => {
        const harness = createCliHarness();
        const before = harness.storedCredential();
        harness.fake.expireAssertions();
        harness.fake.onRequest = (request) => {
            if (request.path === '/agent/identity') harness.io.interrupt();
        };

        const result = await harness.run('topics', 'list');

        expect(result.exitCode).toBe(130);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_INTERRUPTED' });
        expect(harness.fake.requestsTo('/v1/topics')).toHaveLength(0);
        expect(harness.storedCredential()).not.toEqual(before);
        expect([...harness.io.files.keys()]).toEqual([TEST_CLI_CREDENTIAL_PATH]);
        expect((await harness.run('auth', 'status')).exitCode).toBe(0);
    });

    it('says it was interrupted when it was waiting for another command to finish with the sign-in', async () => {
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        const { createExclusiveFile } = harness.io;
        Object.assign(harness.io, {
            createExclusiveFile: async (filePath: string, contents: string) => {
                harness.io.interrupt();
                harness.io.files.set(filePath, contents);
                return createExclusiveFile(filePath, contents);
            },
        });

        const result = await harness.run('auth', 'status');

        expect(result.exitCode).toBe(130);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_INTERRUPTED' });
    });

    it('does not claim a tool call was not made', async () => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (request.body.includes('"tools/call"')) harness.io.interrupt();
        };

        const result = await harness.run('mcp', 'call', 'modem_agent_invoke', '--input', '{"prompt":"hi","idempotency_key":"k1"}', '--yes');

        expect(result.exitCode).toBe(130);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_INTERRUPTED',
            retryable: false,
            details: { request_outcome: 'unknown' },
        });
    });

    it('ends status instead of reporting the interrupted check as a state', async () => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (request.path === '/mcp') harness.io.interrupt();
        };

        expect((await harness.run('status')).exitCode).toBe(130);
    });
});

describe('MCP sessions', () => {
    it.each([
        ['an unknown tool', ['mcp', 'call', 'no_such_tool'], 4],
        ['an unknown tool to describe', ['mcp', 'describe', 'no_such_tool'], 4],
        ['a tool list', ['mcp', 'tools'], 0],
        ['a question', ['ask', 'hello'], 0],
    ])('are closed after %s', async (_name, argv, exitCode) => {
        const harness = createCliHarness();
        harness.fake.mcpUseSessions = true;

        const result = await harness.run(...argv);

        expect(result.exitCode).toBe(exitCode);
        expect(harness.fake.requestsTo('/mcp').filter((request) => request.method === 'DELETE')).toHaveLength(1);
    });
});

describe('stdout that fails or closes', () => {
    /** Runs the CLI with an API key on IO changed by `change`, and returns what reached each stream. */
    async function runWith(change: (io: CliIo) => Partial<CliIo>, argv: readonly string[], signal?: AbortSignal) {
        const fake = new FakeModem();
        fake.failNext('/v1/topics', () => Response.json({ id: 't1' }, { status: 201 }));
        const base = createAuthenticatedTestCliIo({ env: { MODEM_API_KEY: fake.apiKey, MODEM_TELEMETRY: '0' } });
        const exitCode = await runModemCli(argv, { io: { ...base, ...change(base) }, fetchImplementation: fake.fetch, signal });
        return { exitCode, fake, stdout: base.stdout.join(''), stderr: base.stderr.join('') };
    }

    it('reports an applied write whose result a pipe refused only after taking it', async () => {
        let isReported = false;
        const result = await runWith(
            () => ({
                writeStdoutBytes: () => undefined,
                writeStdout: () => {
                    if (isReported) throw outputFailure;
                },
                flushOutput: async () => {
                    if (isReported) return;
                    isReported = true;
                    throw outputFailure;
                },
            }),
            WRITE,
        );

        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.stderr)).toMatchObject({
            error: {
                code: 'CLI_OUTPUT_WRITE_FAILED',
                details: {
                    request_outcome: 'applied',
                    idempotency_key: result.fake.requestsTo('/v1/topics')[0]?.idempotencyKey,
                },
            },
        });
    });

    it('writes a failure again on stderr when stdout loses it afterwards', async () => {
        let hasFailed = false;
        const result = await runWith(
            () => ({
                writeStdout: () => {
                    if (hasFailed) throw outputFailure;
                },
                flushOutput: async () => {
                    if (hasFailed) return;
                    hasFailed = true;
                    throw outputFailure;
                },
            }),
            ['topics', 'list', '--nope'],
        );

        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'CLI_OUTPUT_WRITE_FAILED' } });
    });

    it('still ends with an exit code when neither stream can be written', async () => {
        const fail = (): never => {
            throw outputFailure;
        };

        const result = await runWith(() => ({ writeStdout: fail, writeStdoutBytes: fail, writeStderr: fail }), WRITE);

        expect(result.exitCode).toBe(1);
    });

    it('stops without a failure once the reader of stdout has gone', async () => {
        const closed = new AbortController();
        closed.abort(createOutputClosed());

        const result = await runWith(() => ({}), ['topics', 'list', '--format', 'jsonl'], closed.signal);

        expect(result).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
        expect(result.fake.requests).toHaveLength(0);
    });
});
