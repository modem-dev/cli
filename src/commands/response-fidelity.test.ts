import { createCliHarness, type CliHarness } from '../testing/cli-harness.ts';

/** What the server sent is what the caller gets: driven through the whole CLI, for every way a response is read. */

/** One page of topics holding more than 10,000 JSON values. */
function createTopicPage(page: number, totalCount: number) {
    return {
        data: Array.from({ length: 100 }, (_row, index) => ({
            id: `topic_${page}_${index}`,
            metrics: Array.from({ length: 120 }, (_metric, metric) => metric),
        })),
        totalCount,
        page,
        limit: 100,
    };
}

function createApiKeyHarness(): CliHarness {
    const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_rejected_key' } } });
    return harness;
}

describe('a response of more than 10,000 values', () => {
    it('is returned whole by a generated list', async () => {
        const harness = createCliHarness();
        const page = createTopicPage(1, 100);
        harness.fake.failNext('/v1/topics', () => Response.json(page));

        const result = await harness.run('topics', 'list', '--limit', '100');

        expect(result.exitCode).toBe(0);
        expect(result.envelope().data).toEqual(page.data);
    });

    it.each([[['--all']], [['--format', 'jsonl']]])('is returned whole across pages with %j', async (options) => {
        const harness = createCliHarness();
        const pages = [createTopicPage(1, 200), createTopicPage(2, 200)];
        for (const page of pages) harness.fake.failNext('/v1/topics', () => Response.json(page));

        const result = await harness.run('topics', 'list', '--limit', '100', ...options);

        expect(result.exitCode).toBe(0);
        const rows = options.includes('jsonl')
            ? result.stdout
                  .trimEnd()
                  .split('\n')
                  .map((line) => JSON.parse(line))
            : result.envelope().data;
        expect(rows).toEqual(pages.flatMap((page) => page.data));
    });

    it('is returned whole by modem api', async () => {
        const harness = createCliHarness();
        const numbers = Array.from({ length: 10_001 }, (_value, index) => index);
        harness.fake.failNext('/v1/numbers', () => Response.json(numbers));

        const result = await harness.run('api', 'GET', '/numbers');

        expect(JSON.parse(result.stdout)).toEqual(numbers);
    });

    it('is returned whole by the MCP client, with credential-named fields intact', async () => {
        const inputSchema = {
            type: 'object',
            properties: { page_token: { type: 'string' }, values: { type: 'array', items: { type: 'number' } } },
            required: ['page_token'],
        };
        const input = { page_token: 'next-1', values: Array.from({ length: 12_000 }, (_value, index) => index) };
        const harness = createCliHarness({ io: { files: { '/workspace/input.json': JSON.stringify(input) } } });
        harness.fake.tools = Array.from({ length: 1_500 }, (_tool, index) => ({
            name: `echo_${index}`,
            description: 'Echo the input.',
            inputSchema,
            annotations: { readOnlyHint: true },
        }));

        const described = await harness.run('mcp', 'describe', 'echo_1499');
        const called = await harness.run('mcp', 'call', 'echo_1499', '--input', '@input.json');
        const refused = await harness.run('mcp', 'call', 'echo_1499', '--input', '{}');

        expect(JSON.stringify(described.envelope().data)).toContain(JSON.stringify(inputSchema));
        expect(called.data().structured_content).toEqual({ echoed: input });
        expect(refused.envelope().error?.code).toBe('CLI_INPUT_VALIDATION_FAILED');
    });

    it('is refused by name when it is nested too deeply to read', async () => {
        const harness = createCliHarness();
        const body = `${'[{"a":'.repeat(3_000)}1${'}]'.repeat(3_000)}`;
        harness.fake.failNext('/v1/topics', () => new Response(body, { headers: { 'content-type': 'application/json' } }), 3);

        const generated = await harness.run('topics', 'get', '11111111-1111-4111-8111-111111111111');
        const raw = await harness.run('api', 'GET', '/topics');
        const indented = await harness.run('api', 'GET', '/topics', '--format', 'pretty');

        expect(generated.envelope().error).toMatchObject({ code: 'CLI_RESPONSE_STRUCTURE_LIMIT', details: { maximum_depth: 1_000 } });
        expect(raw.stdout).toBe(body);
        expect(indented.stdout).toBe(body);
    });
});

describe('a field named like a credential', () => {
    const topic = { id: 'topic_1', nextPageToken: 'abc', total_tokens: 1200, secret_santa: { cookie: 'oatmeal' } };

    it('is returned as it was sent, on every path', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/topics', () => Response.json(topic), 5);

        const generated = await harness.run('topics', 'get', '11111111-1111-4111-8111-111111111111');
        const raw = await harness.run('api', 'GET', '/topics/1');
        await harness.run('api', 'GET', '/topics/1', '--output-file', 'read.json');
        await harness.run('api', 'POST', '/topics', '--data', '{}', '--output-file', 'write.json');
        harness.fake.failNext('/v1/topics', () => Response.json(topic, { status: 409 }));
        await harness.run('topics', 'get', '11111111-1111-4111-8111-111111111111', '--output-file', 'topic.json');
        const failed = await harness.run('topics', 'get', '11111111-1111-4111-8111-111111111111');

        expect(generated.envelope().data).toEqual(topic);
        for (const text of [raw.stdout, harness.io.files.get('/workspace/read.json'), harness.io.files.get('/workspace/write.json')]) {
            expect(text).toBe(JSON.stringify(topic));
        }
        expect(harness.io.files.get('/workspace/topic.json')).toContain(JSON.stringify(topic));
        expect(failed.envelope().error?.details).toEqual(topic);
    });
});

describe('the body modem api returns', () => {
    const EXACT_JSON = '{ "id": 12345678901234567890,\t"rate":1.10, "e":"\\u00e9 \\" }", "none":[ ], "o":{}, "list":[1,{"a":null}] }';
    const respondExactly = () => new Response(EXACT_JSON, { headers: { 'content-type': 'application/json' } });

    it('is the server’s own text on a pipe and in a file, for reads and writes', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/exact', respondExactly, 6);

        const read = await harness.run('api', 'GET', '/exact');
        const readJson = await harness.run('api', 'GET', '/exact', '--json');
        const write = await harness.run('api', 'POST', '/exact', '--data', '{}');
        const readFile = await harness.run('api', 'GET', '/exact', '--output-file', 'read.json');
        const writeFile = await harness.run('api', 'POST', '/exact', '--data', '{}', '--output-file', 'write.json');

        expect([read.stdout, readJson.stdout, write.stdout]).toEqual([EXACT_JSON, EXACT_JSON, EXACT_JSON]);
        expect(harness.io.files.get('/workspace/read.json')).toBe(EXACT_JSON);
        expect(harness.io.files.get('/workspace/write.json')).toBe(EXACT_JSON);
        for (const receipt of [readFile, writeFile]) {
            expect(JSON.parse(receipt.stdout)).toMatchObject({ format: 'raw', byte_count: Buffer.byteLength(EXACT_JSON) });
        }
    });

    it.each([
        ['with --format pretty', {}, ['--format', 'pretty']],
        ['on a terminal', { stdoutIsTTY: true }, []],
    ])('keeps every number and string when it is indented %s', async (_name, io, options) => {
        const harness = createCliHarness({ io });
        harness.fake.failNext('/v1/exact', respondExactly);

        const result = await harness.run('api', 'GET', '/exact', ...options);

        expect(result.stdout.split('\n')).toEqual([
            '{',
            '  "id": 12345678901234567890,',
            '  "rate": 1.10,',
            '  "e": "\\u00e9 \\" }",',
            '  "none": [],',
            '  "o": {},',
            '  "list": [',
            '    1,',
            '    {',
            '      "a": null',
            '    }',
            '  ]',
            '}',
            '',
        ]);
    });

    it('keeps bytes that are not text', async () => {
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]);
        const harness = createCliHarness();
        harness.fake.failNext('/v1/image', () => new Response(bytes, { headers: { 'content-type': 'image/png' } }));

        expect((await harness.run('api', 'GET', '/image')).stdoutBytes).toEqual(bytes);
    });

    it('ends plain text with one newline on a terminal', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.failNext('/v1/text', () => new Response('plain \u001B[2J'));

        expect((await harness.run('api', 'GET', '/text')).stdout).toBe('plain \\u001b[2J\n');
    });

    it('has a secret the CLI sent replaced on stdout and in files, and nowhere else changed', async () => {
        const secret = 'caller"secret-value';
        const harness = createCliHarness();
        const body = JSON.stringify({ rate: 1.5, echoed: `was ${secret}` });
        harness.fake.failNext('/v1/echo', () => new Response(body, { headers: { 'content-type': 'application/json' } }), 3);
        const header = ['--header', `X-Api-Key: ${secret}`];
        const expected = '{"rate":1.5,"echoed":"was [REDACTED]"}';

        const read = await harness.run('api', 'GET', '/echo', ...header);
        await harness.run('api', 'GET', '/echo', ...header, '--output-file', 'read.json');
        await harness.run('api', 'POST', '/echo', '--data', '{}', ...header, '--output-file', 'write.json');

        expect(read.stdout).toBe(expected);
        expect(harness.io.files.get('/workspace/read.json')).toBe(expected);
        expect(harness.io.files.get('/workspace/write.json')).toBe(expected);
    });

    it('never repeats an access token minted for the request itself', async () => {
        const harness = createCliHarness();
        harness.fake.failNext(
            '/v1/echo',
            () => {
                const authorization = harness.fake.requestsTo('/v1/echo').at(-1)?.authorization;
                return new Response(`you sent ${authorization}`);
            },
            2,
        );

        const read = await harness.run('api', 'GET', '/echo');
        await harness.run('api', 'GET', '/echo', '--output-file', 'echo.txt');

        expect(read.stdout).toBe('you sent Bearer [REDACTED]');
        expect(harness.io.files.get('/workspace/echo.txt')).toBe('you sent Bearer [REDACTED]');
    });

    it('is replaced even in a property JSON decoding discards', async () => {
        const harness = createCliHarness();
        const body = '{"key":"caller-secret","key":"later"}';
        harness.fake.failNext('/v1/echo', () => new Response(body, { headers: { 'content-type': 'application/json' } }));

        const result = await harness.run('api', 'GET', '/echo', '--header', 'X-Api-Key: caller-secret');

        expect(result.stdout).toBe('{"key":"[REDACTED]","key":"later"}');
    });
});

describe('a failure modem api receives', () => {
    it.each([
        ['an HTML page', 'text/html', '<html>502 Bad Gateway</html>'],
        ['text with no charset', 'text/plain', 'upstream down'],
        ['text that looks percent-encoded', 'text/plain; charset=utf-8', 'progress 50%ff'],
        ['malformed JSON', 'application/json', '{"path":"C:\\x"'],
    ])('prints %s as it arrived', async (_name, contentType, body) => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/topics', () => new Response(body, { status: 502, headers: { 'content-type': contentType } }));

        const result = await harness.run('api', 'GET', '/topics');

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe(body);
    });

    it.each(['GET', 'HEAD'])('reports a %s answered with no body in the standard envelope', async (method) => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/topics', () => new Response(null, { status: 404, headers: { 'content-type': 'application/json' } }));

        const result = await harness.run('api', method, '/topics');

        expect(result.exitCode).toBe(4);
        expect(result.envelope()).toMatchObject({ ok: false, error: { code: 'HTTP_404' }, meta: { status: 404 } });
    });

    it('withholds a body that repeats a secret, however JSON escapes it', async () => {
        const harness = createCliHarness();
        const body = String.raw`{"message":"bad key caller\u002dsecret"}`;
        harness.fake.failNext('/v1/topics', () => new Response(body, { status: 400, headers: { 'content-type': 'application/json' } }));

        const result = await harness.run('api', 'GET', '/topics', '--header', 'X-Api-Key: caller-secret');

        expect(result.envelope().error?.message).toBe('bad key [REDACTED]');
    });
});

describe('a live credential the server repeats in another encoding', () => {
    const KEY = 'modem_rejected_key';
    const percentEncodeAll = (text: string): string => text.replaceAll(/./gu, (character) => `%${Buffer.from(character).toString('hex')}`);
    const jsonEscapeAll = (text: string): string => text.replaceAll(/./gu, (character) => `\\u00${Buffer.from(character).toString('hex')}`);
    const utf16be = (text: string): Buffer => Buffer.from(text, 'utf16le').swap16();

    const encodings: readonly (readonly [string, string, (text: string) => Buffer, string])[] = [
        ['percent-encoded in lower case', 'text/plain', Buffer.from, percentEncodeAll(KEY)],
        ['percent-encoded in upper case', 'text/plain', Buffer.from, percentEncodeAll(KEY).toUpperCase()],
        ['with only its punctuation percent-encoded', 'text/html', Buffer.from, 'modem%5Frejected%5Fkey'],
        ['JSON-escaped in malformed JSON', 'application/json', Buffer.from, jsonEscapeAll(KEY)],
        ['in UTF-16LE, declared', 'text/plain; charset=utf-16le', (text) => Buffer.from(text, 'utf16le'), KEY],
        ['in UTF-16LE, undeclared', 'application/octet-stream', (text) => Buffer.from(text, 'utf16le'), KEY],
        ['in UTF-16LE with a byte-order mark', 'text/plain; charset=utf-16', (text) => Buffer.from(`\uFEFF${text}`, 'utf16le'), KEY],
        ['in UTF-16BE, declared', 'text/plain; charset=utf-16be', utf16be, KEY],
        ['in UTF-16BE with a byte-order mark', 'application/json', (text) => utf16be(`\uFEFF${text}`), KEY],
        ['percent-encoded in UTF-16LE', 'text/plain; charset=utf-16le', (text) => Buffer.from(text, 'utf16le'), percentEncodeAll(KEY)],
    ];

    it.each(encodings)('is withheld from a failure when it is %s', async (_name, contentType, encode, spelling) => {
        const harness = createApiKeyHarness();
        const body = Uint8Array.from(encode(`{"message":"bad key ${spelling}"`));
        harness.fake.failNext('/v1/topics', () => new Response(body, { status: 500, headers: { 'content-type': contentType } }));

        const result = await harness.run('api', 'GET', '/topics');

        expect(result.exitCode).toBe(1);
        expect(result.envelope()).toMatchObject({ ok: false, error: { code: 'HTTP_500' }, meta: { status: 500 } });
        expect(result.stdout).not.toContain(spelling);
    });

    it.each(encodings)('is replaced on stdout and in files when it is %s', async (_name, contentType, encode, spelling) => {
        const harness = createApiKeyHarness();
        const body = Uint8Array.from(encode(`é <${spelling}> after`));
        const expected = encode('é <[REDACTED]> after');
        harness.fake.failNext('/v1/echo', () => new Response(body, { headers: { 'content-type': contentType } }), 2);

        const read = await harness.run('api', 'GET', '/echo');
        await harness.run('api', 'GET', '/echo', '--output-file', 'echo.txt');

        expect(read.stdoutBytes).toEqual(expected);
        expect(harness.io.files.get('/workspace/echo.txt')).toBe(expected.toString('utf8'));
    });

    it('is replaced in a generated command’s result and failure when it is percent-encoded', async () => {
        const harness = createApiKeyHarness();
        const topicId = '11111111-1111-4111-8111-111111111111';
        const body = { message: `see /x?key=${percentEncodeAll(KEY)}` };
        harness.fake.failNext('/v1/topics', () => Response.json(body));
        const read = await harness.run('topics', 'get', topicId);
        harness.fake.failNext('/v1/topics', () => Response.json(body, { status: 400 }));
        const failed = await harness.run('topics', 'get', topicId);

        expect(read.data()).toEqual({ message: 'see /x?key=[REDACTED]' });
        expect(failed.envelope().error?.message).toBe('see /x?key=[REDACTED]');
        expect(failed.stdout).not.toContain(percentEncodeAll(KEY));
    });
});

describe('response headers', () => {
    it.each(['x-request-id', 'request-id', 'retry-after'])('bounds a long %s instead of failing the command', async (name) => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/topics', () => Response.json({ id: 'topic_1' }, { headers: { [name]: `é${'r'.repeat(5_000)}` } }), 2);

        const generated = await harness.run('topics', 'get', '11111111-1111-4111-8111-111111111111');
        const raw = await harness.run('api', 'GET', '/topics');

        expect([generated.exitCode, raw.exitCode]).toEqual([0, 0]);
        const value = generated.envelope().meta?.[name === 'retry-after' ? 'retry_after' : 'request_id'];
        expect(value).toMatch(/^ér+\.\.\.\[truncated\]$/u);
        expect(Buffer.byteLength(String(value))).toBeLessThanOrEqual(1_024);
    });
});

describe('a rejected API key', () => {
    it('is not answered with advice to sign in, which could not help', async () => {
        const harness = createApiKeyHarness();

        const result = await harness.run('topics', 'list');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AUTH_REQUIRED', details: { reason: 'rejected', source: 'environment', code: 'UNAUTHORIZED' } },
        });
        expect(result.envelope().error?.message).toContain('MODEM_API_KEY was rejected');
        expect(result.envelope()).not.toHaveProperty('next_steps');
    });

    it('is said for a write too, while a rejected sign-in still leads to signing in', async () => {
        const write = ['topics', 'update', '11111111-1111-4111-8111-111111111111', '--input', '{"priority":"high"}'];
        const person = createCliHarness();
        person.fake.failNext('/v1/topics', () => Response.json({ message: 'no' }, { status: 401 }), 2);

        const withKey = await createApiKeyHarness().run(...write);
        const signedIn = await person.run(...write);

        expect(withKey.envelope().error?.message).toContain('MODEM_API_KEY was rejected');
        expect(signedIn.envelope().next_steps).toEqual([{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }]);
    });
});
