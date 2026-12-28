import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createCliHarness, type CliHarness, type CliRunResult } from '../testing/cli-harness.ts';

/**
 * What a write reports when it fails without a usable result: its outcome, the idempotency key that makes
 * repeating it safe, and nothing the caller typed. Driven through the whole CLI, signed in as a person.
 */

const TOPIC_ID = '11111111-1111-4111-8111-111111111111';
/** How long the CLI waits for response headers. */
const HTTP_RESPONSE_HEADER_TIMEOUT_MS = 30_000;
const SECRET = 'caller-secret-value';
const RAW_WRITE = ['api', 'POST', '/topics', '--data', '{"name":"Slow exports"}'];
const GENERATED_WRITE = ['topics', 'update', TOPIC_ID, '--input', '{"priority":"high"}'];
const WRITES = [
    ['a raw write', RAW_WRITE],
    ['a generated write', GENERATED_WRITE],
] as const;
const DISCOVERY_PATH = '/.well-known/oauth-protected-resource';
const TOKEN_PATH = '/oauth2/token';
const REFRESH_PATH = '/agent/identity';
const WRITE_PATH = '/v1/topics';

/** Drops the connection before any response, as a reset socket does. */
function dropConnection(): never {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
}

function unavailable(): Response {
    return new Response('down', { status: 503 });
}

function unauthorized(): Response {
    return Response.json({ code: 'UNAUTHORIZED', message: 'Invalid or expired token' }, { status: 401 });
}

function neverAnswer(): Promise<Response> {
    return new Promise(() => undefined);
}

function createTerminalHarness(): CliHarness {
    return createCliHarness({ io: { stdoutIsTTY: true, stderrIsTTY: true } });
}

/** Runs a command and lets the response header deadline pass once a request has reached `stalledPath`. */
async function runPastHeaderTimeout(harness: CliHarness, stalledPath: string, argv: readonly string[]): Promise<CliRunResult> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
        vi.useRealTimers();
    });
    const running = harness.run(...argv);
    await vi.waitFor(() => expect(harness.fake.requestsTo(stalledPath)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(HTTP_RESPONSE_HEADER_TIMEOUT_MS);
    return running;
}

/** The one idempotency key every write request so far was sent with. */
function sentKey(harness: CliHarness): string {
    const keys = new Set(harness.fake.requestsTo(WRITE_PATH).map((request) => request.idempotencyKey));
    const [key] = keys;
    if (keys.size !== 1 || key === undefined || key === null) throw new Error('Expected every write to carry one idempotency key');
    return key;
}

/** Asserts a JSON failure reports an unknown outcome, the key that was sent, and how to use it. */
function expectUnknownOutcome(harness: CliHarness, result: CliRunResult): void {
    const key = sentKey(harness);
    const envelope = result.envelope();
    expect(result.exitCode).toBe(1);
    expect(envelope.error).toMatchObject({ retryable: true, details: { request_outcome: 'unknown', idempotency_key: key } });
    expect(envelope.error?.message).toContain(`run the same command again with --idempotency-key ${key}`);
    expect(envelope).not.toHaveProperty('next_steps');
}

/** Asserts a JSON failure claims no outcome and hands out no key. */
function expectNoOutcome(result: CliRunResult): void {
    const { error } = result.envelope();
    expect(error?.details).not.toHaveProperty('request_outcome');
    expect(error?.details).not.toHaveProperty('idempotency_key');
    expect(error?.message).not.toContain('--idempotency-key');
}

describe('what a failed write repeats', () => {
    const secretCommands = [
        ['a raw query value', ['api', 'POST', '/topics', '--query', `access_token=${SECRET}`]],
        ['a signed URL', ['api', 'PUT', `/topics/upload?signature=${SECRET}`, '--data', '{}']],
        ['a raw body', ['api', 'POST', '/topics', '--data', JSON.stringify({ token: SECRET })]],
        ['a raw header', ['api', 'POST', '/topics', '--header', `X-Session: ${SECRET}`]],
        ['a generated input', ['topics', 'archive', TOPIC_ID, '--input', JSON.stringify({ archived: true, archivedReason: SECRET })]],
        ['a generated option', ['topics', 'archive', TOPIC_ID, '--reason', SECRET]],
    ] as const;

    it.each(secretCommands)('never prints %s when the outcome is unknown', async (_name, argv) => {
        for (const harness of [createCliHarness(), createTerminalHarness()]) {
            harness.fake.failNext(WRITE_PATH, dropConnection);

            const result = await harness.run(...argv);

            expect(result.stdout + result.stderr).toContain(sentKey(harness));
            expect(result.stdout + result.stderr).not.toContain(SECRET);
        }
    });

    it.each(secretCommands)('never prints %s when the applied result cannot be written', async (_name, argv) => {
        for (const harness of [createCliHarness(), createTerminalHarness()]) {
            harness.fake.failNext(WRITE_PATH, () => {
                harness.io.files.set('/workspace/result.json', 'taken');
                return Response.json({ id: TOPIC_ID });
            });

            const result = await harness.run(...argv, '--output-file', 'result.json');

            expect(result.exitCode).toBe(3);
            expect(result.stdout + result.stderr).toContain(sentKey(harness));
            expect(result.stdout + result.stderr).not.toContain(SECRET);
        }
    });

    it('offers no command after a failed read', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, dropConnection);

        const result = await harness.run('topics', 'get', TOPIC_ID);

        expect(result.envelope().error).toMatchObject({ code: 'CLI_NETWORK_REQUEST_FAILED', retryable: true, details: {} });
        expect(result.envelope()).not.toHaveProperty('next_steps');
        expect(result.stdout).not.toContain(TOPIC_ID);
    });
});

describe('the instruction to repeat a write', () => {
    it.each(WRITES)('repeats %s under the reported key', async (_name, argv) => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, dropConnection);
        expectUnknownOutcome(harness, await harness.run(...argv));
        harness.fake.failNext(WRITE_PATH, () => Response.json({ id: TOPIC_ID }));

        const repeated = await harness.run(...argv, '--idempotency-key', sentKey(harness));

        expect(repeated.exitCode).toBe(0);
        const [first, second] = harness.fake.requestsTo(WRITE_PATH);
        expect(second).toMatchObject({ path: first?.path, body: first?.body, idempotencyKey: first?.idempotencyKey });
    });

    it('quotes a key a shell would split', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, dropConnection);

        const result = await harness.run(...RAW_WRITE, '--idempotency-key', 'my key');

        expect(result.envelope().error?.message).toContain("--idempotency-key 'my key'");
    });

    it('is given with the key for a retryable HTTP failure, without claiming an outcome', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, () => Response.json({ code: 'BUSY', message: 'Try later.' }, { status: 503 }));

        const result = await harness.run(...GENERATED_WRITE);

        const key = sentKey(harness);
        expect(result.envelope().error).toMatchObject({ code: 'BUSY', retryable: true, details: { idempotency_key: key } });
        expect(result.envelope().error?.message).toContain(`Try later; run the same command again with --idempotency-key ${key}`);
        expect(result.envelope().error?.details).not.toHaveProperty('request_outcome');
        expect(result.envelope()).not.toHaveProperty('next_steps');
    });
});

describe('a write that fails before it is sent', () => {
    it.each(
        WRITES.flatMap(([write, argv]) => [
            { write, argv, step: 'discovery drops', path: DISCOVERY_PATH, respond: dropConnection, code: 'CLI_NETWORK_REQUEST_FAILED' },
            {
                write,
                argv,
                step: 'the token exchange drops',
                path: TOKEN_PATH,
                respond: dropConnection,
                code: 'CLI_NETWORK_REQUEST_FAILED',
            },
            {
                write,
                argv,
                step: 'the sign-in service is unavailable',
                path: TOKEN_PATH,
                respond: unavailable,
                code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE',
            },
        ]),
    )('claims no outcome for $write when $step', async ({ argv, path, respond, code }) => {
        const harness = createCliHarness();
        harness.fake.failNext(path, respond);

        const result = await harness.run(...argv);

        expect(harness.fake.requestsTo(WRITE_PATH)).toHaveLength(0);
        expect(result.envelope().error).toMatchObject({ code, retryable: true });
        expectNoOutcome(result);
    });

    it('claims no outcome when refreshing an expired sign-in fails', async () => {
        const harness = createCliHarness();
        harness.fake.expireAssertions();
        harness.fake.failNext(REFRESH_PATH, unavailable);

        const result = await harness.run(...RAW_WRITE);

        expect(harness.fake.requestsTo(WRITE_PATH)).toHaveLength(0);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE', retryable: true });
        expectNoOutcome(result);
    });

    it('claims no outcome when the token exchange is never answered', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(TOKEN_PATH, neverAnswer);

        const result = await runPastHeaderTimeout(harness, TOKEN_PATH, RAW_WRITE);

        expect(harness.fake.requestsTo(WRITE_PATH)).toHaveLength(0);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE', retryable: true });
        expectNoOutcome(result);
    });
});

describe('a write the server answers with a 401', () => {
    it.each([
        ['the sign-in service is unavailable', unavailable, 'CLI_SIGN_IN_SERVICE_UNAVAILABLE'],
        ['the token exchange drops', dropConnection, 'CLI_NETWORK_REQUEST_FAILED'],
    ])('was rejected, not unknown, when %s during the renewal', async (_name, respond, code) => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, () => {
            harness.fake.failNext(TOKEN_PATH, respond);
            return unauthorized();
        });

        const result = await harness.run(...RAW_WRITE);

        expect(harness.fake.requestsTo(WRITE_PATH)).toHaveLength(1);
        expect(result.envelope().error).toMatchObject({ code, retryable: true });
        expectNoOutcome(result);
    });

    it('is sent again under the same key once the credential is renewed', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, unauthorized);
        harness.fake.failNext(WRITE_PATH, () => Response.json({ id: 'topic_1' }, { status: 201 }));

        const result = await harness.run(...RAW_WRITE);

        expect(result.exitCode).toBe(0);
        const [first, second] = harness.fake.requestsTo(WRITE_PATH);
        expect(first?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/u);
        expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
        expect(second?.authorization).not.toBe(first?.authorization);
    });

    it('is unknown again when the connection drops on the second send', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, unauthorized);
        harness.fake.failNext(WRITE_PATH, dropConnection);

        const result = await harness.run(...RAW_WRITE);

        expect(harness.fake.requestsTo(WRITE_PATH)).toHaveLength(2);
        expectUnknownOutcome(harness, result);
    });
});

describe('a write the server applied before its response was lost', () => {
    const lostBodies = [
        ['is over the size limit', () => new Response(new Uint8Array(16 * 1024 * 1024 + 1)), 'CLI_HTTP_RESPONSE_TOO_LARGE', false],
        [
            'breaks off',
            () => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error('ECONNRESET')) })),
            'CLI_NETWORK_RESPONSE_READ_FAILED',
            true,
        ],
    ] as const;

    it.each(WRITES.flatMap(([write, argv]) => lostBodies.map((lost) => [write, ...lost, argv] as const)))(
        'is applied, not unknown, for %s whose body %s',
        async (_write, _body, respond, code, repeatHelps, argv) => {
            const harness = createCliHarness();
            harness.fake.failNext(WRITE_PATH, respond);

            const result = await harness.run(...argv);

            const { error, meta } = result.envelope();
            expect(error).toMatchObject({
                code,
                retryable: false,
                details: { request_outcome: 'applied', request_status: 200, idempotency_key: sentKey(harness) },
            });
            expect(meta).toMatchObject({ status: 200 });
            expect(error?.message.includes('--idempotency-key')).toBe(repeatHelps);
        },
    );

    it.each(WRITES)('is applied for %s without a key too', async (_name, argv) => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, () => new Response(new Uint8Array(16 * 1024 * 1024 + 1)));

        const { error } = (await harness.run(...argv, '--no-idempotency')).envelope();

        expect(error).toMatchObject({ retryable: false, details: { request_outcome: 'applied', request_status: 200 } });
        expect(error?.details).not.toHaveProperty('idempotency_key');
    });
});

describe('a write sent without a key', () => {
    it.each([408, 429, 500, 503])('is not retryable when it is answered with a %i', async (status) => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, () => Response.json({ code: 'BUSY', message: 'Try later' }, { status }), 2);

        const unkeyed = await harness.run(...GENERATED_WRITE, '--no-idempotency');
        const keyed = await harness.run(...GENERATED_WRITE);

        expect(unkeyed.envelope().error).toMatchObject({ code: 'BUSY', retryable: false });
        expect(keyed.envelope().error).toMatchObject({ code: 'BUSY', retryable: true });
    });
});

describe('a write that was sent and never answered', () => {
    it.each(WRITES)('is unknown for %s when the connection is reset', async (_name, argv) => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, dropConnection);

        const result = await harness.run(...argv);

        expect(result.envelope().error?.code).toBe('CLI_NETWORK_REQUEST_FAILED');
        expectUnknownOutcome(harness, result);
    });

    it('is unknown when no response arrives in time', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, neverAnswer);

        const result = await runPastHeaderTimeout(harness, WRITE_PATH, RAW_WRITE);

        expect(result.envelope().error?.code).toBe('CLI_HTTP_HEADER_TIMEOUT');
        expectUnknownOutcome(harness, result);
    });

    // A failed lookup or connect rejects with the same `fetch failed` as a reset, and the transport reads no more into it.
    it.each(['ENOTFOUND', 'ECONNREFUSED'])('is unknown when fetch rejects with %s', async (code) => {
        const harness = createCliHarness();
        harness.fake.failNext(WRITE_PATH, () => {
            throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
        });

        const result = await harness.run(...RAW_WRITE);

        expect(result.envelope().error?.code).toBe('CLI_NETWORK_REQUEST_FAILED');
        expectUnknownOutcome(harness, result);
    });
});

describe('a failed write on a terminal', () => {
    it('shows an unknown outcome, the key and what to do with it', async () => {
        const harness = createTerminalHarness();
        harness.fake.failNext(WRITE_PATH, neverAnswer);

        const result = await runPastHeaderTimeout(harness, WRITE_PATH, RAW_WRITE);

        const key = sentKey(harness);
        expect(result.stdout).toBe('');
        expect(result.stderr.split('\n')).toEqual([
            `error: API response headers exceeded the 30000ms timeout; run the same command again with --idempotency-key ${key} so the change is not applied twice`,
            '  code: CLI_HTTP_HEADER_TIMEOUT',
            '  outcome: unknown',
            `  idempotency key: ${key}`,
            '  retryable: yes',
            '',
        ]);
    });

    it('shows an applied outcome, the key and what to do with it', async () => {
        const harness = createTerminalHarness();
        harness.fake.failNext(WRITE_PATH, () => new Response('{"broken":', { headers: { 'Content-Type': 'application/json' } }));

        const result = await harness.run(...GENERATED_WRITE);

        const key = sentKey(harness);
        expect(result.stdout).toBe('');
        expect(result.stderr.split('\n')).toEqual([
            `error: Response is invalid for topics update; run the same command again with --idempotency-key ${key} so the change is not applied twice`,
            '  code: CLI_RESPONSE_INVALID',
            '  outcome: applied',
            `  idempotency key: ${key}`,
            '',
        ]);
    });

    it('keeps server text in the reported fields on its own line and free of control characters', async () => {
        const harness = createTerminalHarness();
        harness.fake.failNext(WRITE_PATH, () =>
            Response.json(
                { code: 'REFUSED', message: 'No', request_outcome: 'applied\n  next: evil', idempotency_key: 'k\n  next: evil\u001B[2J' },
                { status: 409 },
            ),
        );

        const result = await harness.run(...GENERATED_WRITE);

        expect(result.stderr).not.toContain('\u001B');
        expect(result.stderr.split('\n').some((line) => line.startsWith('  next:'))).toBe(false);
    });
});
