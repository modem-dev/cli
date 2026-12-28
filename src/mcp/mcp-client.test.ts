import { CliExit } from '../core/cli-errors.ts';
import type { CliProtocolObject } from '../output/cli-output.ts';
import { FakeModem } from '../testing/fake-modem.ts';
import { McpClient, McpDeadlineReached, type McpClientOptions } from './mcp-client.ts';

const MCP_URL = new URL('https://mcp.modem.dev/mcp');

/** Connects straight to the fake with an API key, so these tests are about the protocol and nothing else. */
function connect(fake: FakeModem, overrides: Partial<McpClientOptions> = {}): Promise<McpClient> {
    return McpClient.connect({
        fetch: (input, init) => {
            const headers = new Headers(init?.headers);
            headers.set('Authorization', `Bearer ${fake.apiKey}`);
            return fake.fetch(input, { ...init, headers });
        },
        credentialKind: 'api_key',
        url: MCP_URL,
        secrets: [fake.apiKey],
        clientVersion: '9.9.9',
        ...overrides,
    });
}

/** One JSON-RPC message as a server-sent event. */
function eventText(message: CliProtocolObject): string {
    return `data: ${JSON.stringify({ jsonrpc: '2.0', ...message })}\n\n`;
}

function streamResponse(text: string): Response {
    return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}

function eventStream(...messages: CliProtocolObject[]): Response {
    return streamResponse(messages.map(eventText).join(''));
}

describe('McpClient handshake', () => {
    it('initializes, acknowledges, and sends the negotiated protocol version on later requests', async () => {
        const fake = new FakeModem();

        const client = await connect(fake);
        await client.listTools();

        const [initialize, initialized, list] = fake.requestsTo('/mcp');
        expect(JSON.parse(initialize?.body ?? '')).toMatchObject({
            jsonrpc: '2.0',
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', clientInfo: { name: 'modem-cli', version: '9.9.9' }, capabilities: {} },
        });
        expect(JSON.parse(initialized?.body ?? '')).toEqual({ jsonrpc: '2.0', method: 'notifications/initialized' });
        expect(list?.protocolVersion).toBe('2025-06-18');
        expect(client.server).toEqual({ protocolVersion: '2025-06-18', name: 'fake-modem', version: '1.0.0' });
    });

    it('adopts an older protocol version the server answers with', async () => {
        const fake = new FakeModem();
        fake.mcpProtocolVersion = '2025-03-26';

        const client = await connect(fake);
        await client.listTools();

        expect(fake.requestsTo('/mcp').at(-1)?.protocolVersion).toBe('2025-03-26');
    });

    it('refuses a protocol version it does not implement instead of guessing at its wire format', async () => {
        const fake = new FakeModem();
        fake.mcpProtocolVersion = '2099-01-01';

        await expect(connect(fake)).rejects.toMatchObject({
            code: 'CLI_MCP_PROTOCOL_UNSUPPORTED',
            safeDetails: { server_protocol_version: '2099-01-01' },
        });
    });

    it('carries the session id the server issues and ends the session on close', async () => {
        const fake = new FakeModem();
        fake.mcpUseSessions = true;

        const client = await connect(fake);
        await client.listTools();
        await client.close();

        const requests = fake.requestsTo('/mcp');
        expect(requests[0]?.sessionId).toBeNull();
        expect(requests.slice(1).map((request) => request.sessionId)).toEqual(['mcp_session_1', 'mcp_session_1', 'mcp_session_1']);
        expect(requests.at(-1)?.method).toBe('DELETE');
    });

    it('re-initializes once and retries when the server no longer knows the session', async () => {
        const fake = new FakeModem();
        fake.mcpUseSessions = true;
        const client = await connect(fake);
        fake.expireMcpSessions();

        const tools = await client.listTools();

        expect(tools.length).toBeGreaterThan(0);
        expect(fake.requestsTo('/mcp').at(-1)?.sessionId).toBe('mcp_session_2');
    });

    it('sends no DELETE when the server issued no session', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);

        await client.close();

        expect(fake.requestsTo('/mcp').some((request) => request.method === 'DELETE')).toBe(false);
    });
});

describe('McpClient tools', () => {
    it.each(['json', 'sse'] as const)('lists tools and calls one over a %s response', async (mode) => {
        const fake = new FakeModem();
        fake.mcpResponseMode = mode;
        const client = await connect(fake);

        const tools = await client.listTools();
        const result = await client.callTool('modem_docs', { query: 'sso' });

        expect(tools.map((tool) => tool.name)).toContain('modem_agent_invoke');
        expect(tools.find((tool) => tool.name === 'modem_docs')?.annotations).toEqual({ readOnlyHint: true });
        expect(result).toEqual({
            content: [{ type: 'text', text: 'Getting started' }],
            structuredContent: { pages: [{ title: 'Getting started', url: 'https://modem.ai/docs/start' }] },
            isError: false,
        });
    });

    it('follows tools/list cursors to the end', async () => {
        const fake = new FakeModem();
        fake.mcpToolPageSize = 2;
        const client = await connect(fake);

        const tools = await client.listTools();

        expect(tools).toHaveLength(fake.tools.length);
        const listRequests = fake
            .requestsTo('/mcp')
            .filter((request) => request.body.includes('tools/list'))
            .map((request) => request.body);
        expect(listRequests).toEqual([
            expect.stringContaining('"params":{}'),
            expect.stringContaining('"params":{"cursor":"2"}'),
            expect.stringContaining('"params":{"cursor":"4"}'),
        ]);
    });

    it('surfaces progress notifications that arrive before the result on an event stream', async () => {
        const fake = new FakeModem();
        fake.mcpResponseMode = 'sse';
        fake.mcpProgressMessages = ['Searching topics', 'Reading 12 conversations'];
        const progress: string[] = [];
        const client = await connect(fake, { onProgress: (text) => progress.push(text) });

        await client.callTool('modem_docs', { query: 'sso' });

        expect(progress).toEqual(['Searching topics', 'Reading 12 conversations']);
    });

    it('returns a tool-level error as a result, not as a thrown failure', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);

        const result = await client.callTool('modem_agent_get_run', { conversation_id: 'c', run_id: 'missing' });

        expect(result).toEqual({ content: [{ type: 'text', text: 'Run not found' }], isError: true });
    });

    it('skips a tool it cannot read rather than failing the whole list', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () =>
            Response.json({ jsonrpc: '2.0', id: 2, result: { tools: [{ description: 'nameless' }, { name: 'ok_tool' }] } }),
        );

        const tools = await client.listTools();

        expect(tools).toEqual([{ name: 'ok_tool' }]);
    });
});

describe('McpClient failures', () => {
    it('maps a JSON-RPC error to a CLI failure with the server code and message', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);

        await expect(client.callTool('no_such_tool', {})).rejects.toMatchObject({
            code: 'CLI_MCP_REQUEST_FAILED',
            exitCode: 3,
            safeDetails: { rpc_code: -32602, rpc_message: 'Unknown tool: no_such_tool' },
        });
    });

    it.each([
        ['api_key', 401, 'refused the API key in MODEM_API_KEY; replace it, or unset it'],
        ['api_key', 403, 'refused the API key in MODEM_API_KEY; replace it, or unset it'],
        ['person', 401, 'signing in again will not help'],
        ['person', 403, 'signing in again will not help'],
    ] as const)(
        'says the server refused a valid %s credential with %i, without a step that cannot help',
        async (credentialKind, status, message) => {
            const failure = connect(new FakeModem(), {
                credentialKind,
                fetch: async () => Response.json({ error: 'invalid_token' }, { status }),
            });

            await expect(failure).rejects.toMatchObject({
                code: 'CLI_MCP_CREDENTIAL_REFUSED',
                exitCode: 3,
                status,
                message: expect.stringContaining(message),
                retryable: undefined,
                nextStep: undefined,
            });
        },
    );

    it('maps 503 and an unreachable server to a retryable unavailable failure', async () => {
        const fake = new FakeModem();
        fake.failNext('/mcp', () => Response.json({ error: 'Service Unavailable' }, { status: 503 }));
        await expect(connect(fake)).rejects.toMatchObject({ code: 'CLI_MCP_UNAVAILABLE', retryable: true, status: 503 });

        const unreachable = connect(fake, {
            fetch: async () => {
                throw new TypeError('fetch failed');
            },
        });
        await expect(unreachable).rejects.toMatchObject({ code: 'CLI_MCP_UNAVAILABLE', retryable: true });
    });

    it('maps 429 to rate limited with the retry delay', async () => {
        const fake = new FakeModem();
        fake.failNext('/mcp', () => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } }));

        await expect(connect(fake)).rejects.toMatchObject({ code: 'CLI_RATE_LIMITED', exitCode: 5, retryAfter: '7' });
    });

    it.each([
        ['a body that is not JSON', () => new Response('<html>gateway</html>', { headers: { 'content-type': 'application/json' } })],
        ['JSON that is not JSON-RPC', () => Response.json({ hello: 'world' })],
        ['an answer to a different request id', () => Response.json({ jsonrpc: '2.0', id: 999, result: {} })],
        [
            'an event stream that ends without an answer',
            () => new Response(': keep-alive\n\n', { headers: { 'content-type': 'text/event-stream' } }),
        ],
        [
            'an event stream carrying malformed JSON',
            () => new Response('data: {not json\n\n', { headers: { 'content-type': 'text/event-stream' } }),
        ],
    ])('fails cleanly on %s', async (_name, respond) => {
        const fake = new FakeModem();
        fake.failNext('/mcp', respond);

        const failure = await connect(fake).catch((cause: Error) => cause);

        expect(failure).toBeInstanceOf(CliExit);
        expect(failure).toMatchObject({ exitCode: 1 });
    });

    it('fails with an unrecognized-result error when a tool result has the wrong form', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () => Response.json({ jsonrpc: '2.0', id: 2, result: { content: 'not an array' } }));

        await expect(client.callTool('modem_docs', { query: 'x' })).rejects.toMatchObject({ code: 'CLI_MCP_RESPONSE_INVALID' });
    });

    it('redacts a known credential value from anything the server sends back', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () =>
            Response.json({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: `echo ${fake.apiKey}` }], isError: false } }),
        );

        const result = await client.callTool('modem_docs', { query: 'x' });

        expect(JSON.stringify(result)).not.toContain(fake.apiKey);
    });

    it('declines a server-to-client request and keeps reading for the answer', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        const frames =
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: {} })}\n\n` +
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [], isError: false } })}\n\n`;
        fake.failNext('/mcp', () => new Response(frames, { headers: { 'content-type': 'text/event-stream' } }));

        const result = await client.callTool('modem_docs', { query: 'x' });

        expect(result.isError).toBe(false);
        expect(JSON.parse(fake.requestsTo('/mcp').at(-1)?.body ?? '')).toMatchObject({ id: 'srv-1', error: { code: -32601 } });
    });

    it('answers a server ping and still returns the result, whatever happens to the reply', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () => eventStream({ id: 'srv-1', method: 'ping' }, { id: 2, result: { content: [] } }));
        // The reply to the ping is refused; it is a courtesy and must not cost the caller the answer.
        fake.failNext('/mcp', () => new Response('nope', { status: 500 }));

        expect(await client.callTool('modem_docs', { query: 'x' })).toEqual({ content: [], isError: false });
        expect(JSON.parse(fake.requestsTo('/mcp').at(-1)?.body ?? '')).toEqual({ jsonrpc: '2.0', id: 'srv-1', result: {} });
    });

    it('skips an answer to another request and other event types while it waits for its own', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        const other = eventText({ id: 41, result: { content: [{ type: 'text', text: 'not yours' }] } });
        const own = eventText({ id: 2, result: { content: [{ type: 'text', text: 'yours' }] } });
        fake.failNext('/mcp', () => streamResponse(`event: endpoint\ndata: ignored\n\n${other}${own}`));

        expect((await client.callTool('modem_docs', { query: 'x' })).content).toEqual([{ type: 'text', text: 'yours' }]);
    });

    it('relays log messages that are text and ignores notifications it cannot show', async () => {
        const fake = new FakeModem();
        const progress: string[] = [];
        const client = await connect(fake, { onProgress: (text) => progress.push(text) });
        fake.failNext('/mcp', () =>
            eventStream(
                { method: 'notifications/message', params: { level: 'info', data: 'Reading 3 topics' } },
                { method: 'notifications/message', params: { level: 'info', data: { nested: true } } },
                { method: 'notifications/progress', params: { progressToken: 1, progress: 2 } },
                { method: 'notifications/tools/list_changed' },
                { id: 2, result: { content: [] } },
            ),
        );

        await client.callTool('modem_docs', { query: 'x' });

        expect(progress).toEqual(['Reading 3 topics']);
    });

    it.each([
        ['an answer cut off in the body', 'application/json'],
        ['an answer cut off in the event stream', 'text/event-stream'],
    ])('reports %s as retryable, not as a malformed one', async (_name, contentType) => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () => {
            const body = new ReadableStream({
                pull(controller) {
                    controller.error(new Error('socket hang up'));
                },
            });
            return new Response(body, { headers: { 'content-type': contentType } });
        });

        await expect(client.listTools()).rejects.toMatchObject({ code: 'CLI_MCP_UNAVAILABLE', retryable: true, exitCode: 1 });
    });

    it.each([
        ['404 without a session', 404, 4],
        ['400', 400, 3],
    ])('maps %s to a request failure', async (_name, status, exitCode) => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () => new Response('no', { status }));

        await expect(client.listTools()).rejects.toMatchObject({ code: 'CLI_MCP_REQUEST_FAILED', status, exitCode });
    });

    it('says to upgrade when the server names the protocol version as the problem', async () => {
        const fake = new FakeModem();
        fake.failNext('/mcp', () =>
            Response.json({ jsonrpc: '2.0', id: null, error: { code: -32022, message: 'Unsupported protocol version' } }, { status: 400 }),
        );

        await expect(connect(fake)).rejects.toMatchObject({
            code: 'CLI_MCP_PROTOCOL_UNSUPPORTED',
            safeDetails: { rpc_code: -32022, requested_protocol_version: '2025-06-18' },
        });
    });

    it('maps an internal JSON-RPC error to exit 1: it is not the caller’s to fix', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () => Response.json({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'Internal error' } }));

        await expect(client.listTools()).rejects.toMatchObject({ code: 'CLI_MCP_REQUEST_FAILED', exitCode: 1 });
    });

    it('stops following a tool list that never ends', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        let id = 1;
        fake.failNext('/mcp', () => Response.json({ jsonrpc: '2.0', id: ++id, result: { tools: [], nextCursor: 'again' } }), 1_000);

        await expect(client.listTools()).rejects.toMatchObject({ code: 'CLI_MCP_RESPONSE_INVALID' });
        expect(fake.requestsTo('/mcp').length).toBeLessThan(100);
    });

    it('gives up when the server ends the new session too', async () => {
        const fake = new FakeModem();
        fake.mcpUseSessions = true;
        const client = await connect(fake);
        fake.onRequest = (request) => {
            if (request.body.includes('tools/list')) fake.expireMcpSessions();
        };

        await expect(client.listTools()).rejects.toMatchObject({ code: 'CLI_MCP_RESPONSE_INVALID' });
        expect(fake.requests.filter((request) => request.body.includes('tools/list'))).toHaveLength(2);
    });

    it('does not fail a finished command because the session could not be ended', async () => {
        const fake = new FakeModem();
        fake.mcpUseSessions = true;
        const client = await connect(fake);
        fake.failNext(
            '/mcp',
            () => {
                throw new TypeError('fetch failed');
            },
            1,
            'DELETE',
        );

        await expect(client.close()).resolves.toBeUndefined();
    });

    it('refuses an initialize answer and a tool list it cannot read', async () => {
        const fake = new FakeModem();
        fake.failNext('/mcp', () => Response.json({ jsonrpc: '2.0', id: 1, result: { hello: 'world' } }));
        await expect(connect(fake)).rejects.toMatchObject({ code: 'CLI_MCP_RESPONSE_INVALID' });

        const client = await connect(fake);
        fake.failNext('/mcp', () => Response.json({ jsonrpc: '2.0', id: 2, result: { tools: 'none' } }));
        await expect(client.listTools()).rejects.toMatchObject({ code: 'CLI_MCP_RESPONSE_INVALID' });
    });
});

describe('McpClient answers that are not results', () => {
    it.each([429, 503])('classifies HTTP %i by its status and keeps the JSON-RPC message as a detail', async (status) => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () =>
            Response.json(
                { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Slow down' } },
                { status, headers: { 'retry-after': '7' } },
            ),
        );

        await expect(client.listTools()).rejects.toMatchObject({
            code: status === 429 ? 'CLI_RATE_LIMITED' : 'CLI_MCP_UNAVAILABLE',
            exitCode: status === 429 ? 5 : 1,
            status,
            retryable: true,
            retryAfter: status === 429 ? '7' : undefined,
            safeDetails: { rpc_code: -32000, rpc_message: 'Slow down' },
        });
    });

    it('asks fetch not to follow redirects and refuses one', async () => {
        const redirectModes: (string | undefined)[] = [];

        const failure = connect(new FakeModem(), {
            fetch: async (_input, init) => {
                redirectModes.push(init?.redirect);
                return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/mcp' } });
            },
        });

        await expect(failure).rejects.toMatchObject({
            code: 'CLI_MCP_REQUEST_FAILED',
            exitCode: 3,
            status: 307,
            message: 'The Modem MCP server answered with a redirect (HTTP 307), which this CLI does not follow',
        });
        expect(redirectModes).toEqual(['manual']);
    });
});

describe('McpClient calls that were sent and never answered', () => {
    async function loseAnswer(toolName: string): Promise<McpClient> {
        const fake = new FakeModem();
        const client = await connect(fake);
        await client.listTools();
        fake.failNext('/mcp', () => new Response('bad gateway', { status: 502 }));
        expect(fake.tools.map((tool) => tool.name)).toContain(toolName);
        return client;
    }

    it('does not offer a retry for a tool that may have changed something', async () => {
        const client = await loseAnswer('modem_agent_invoke');

        await expect(client.callTool('modem_agent_invoke', {})).rejects.toMatchObject({
            code: 'CLI_MCP_UNAVAILABLE',
            retryable: false,
            safeDetails: { request_outcome: 'unknown' },
        });
    });

    it('stays retryable for a tool the server marks read-only', async () => {
        const client = await loseAnswer('modem_agent_get_run');

        const failure = client.callTool('modem_agent_get_run', {});

        await expect(failure).rejects.toMatchObject({ code: 'CLI_MCP_UNAVAILABLE', retryable: true, safeDetails: undefined });
    });

    it('stays retryable when the server refused the call before running it', async () => {
        const fake = new FakeModem();
        const client = await connect(fake);
        fake.failNext('/mcp', () => new Response('', { status: 429 }));

        await expect(client.callTool('modem_agent_invoke', {})).rejects.toMatchObject({ code: 'CLI_RATE_LIMITED', retryable: true });
    });
});

describe('McpClient deadlines', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    /** A 200 whose body sends `chunk` every ten seconds and never ends. */
    function dripping(contentType: string, chunk: string): Response {
        let timer: ReturnType<typeof setInterval> | undefined;
        const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
                timer = setInterval(() => controller.enqueue(new TextEncoder().encode(chunk)), 10_000);
            },
            cancel: () => clearInterval(timer),
        });
        return new Response(body, { headers: { 'content-type': contentType } });
    }

    /** Connects, then answers every later request with `answer`. */
    async function connectThen(answer: () => Promise<Response>, overrides: Partial<McpClientOptions> = {}): Promise<McpClient> {
        const fake = new FakeModem();
        fake.mcpUseSessions = true;
        let isConnected = false;
        const client = await connect(fake, {
            ...overrides,
            fetch: (input, init) => {
                if (isConnected) return answer();
                const headers = new Headers(init?.headers);
                headers.set('Authorization', `Bearer ${fake.apiKey}`);
                return fake.fetch(input, { ...init, headers });
            },
        });
        isConnected = true;
        return client;
    }

    const neverAnswers = (): Promise<Response> => new Promise(() => undefined);

    it('gives up on a server that never answers after 30 seconds', async () => {
        const client = await connectThen(neverAnswers);

        await Promise.all([
            expect(client.listTools()).rejects.toMatchObject({
                code: 'CLI_MCP_UNAVAILABLE',
                retryable: true,
                safeDetails: { timeout_ms: 30_000 },
            }),
            vi.advanceTimersByTimeAsync(30_000),
        ]);
    });

    it.each([
        ['application/json', ' '],
        ['text/event-stream', ': keep-alive\n\n'],
    ])('ends an endless %s answer after five minutes', async (contentType, chunk) => {
        const client = await connectThen(async () => dripping(contentType, chunk));

        await Promise.all([
            expect(client.listTools()).rejects.toMatchObject({
                code: 'CLI_MCP_UNAVAILABLE',
                safeDetails: { timeout_ms: 300_000 },
            }),
            vi.advanceTimersByTimeAsync(300_000),
        ]);
    });

    it("ends with the caller's deadline whatever keep-alives arrive, and sends nothing after it", async () => {
        let remaining = 25_000;
        const answer = vi.fn<() => Promise<Response>>(async () => dripping('text/event-stream', ': keep-alive\n\n'));
        const client = await connectThen(answer, { remainingMs: () => remaining });

        await Promise.all([expect(client.listTools()).rejects.toBeInstanceOf(McpDeadlineReached), vi.advanceTimersByTimeAsync(25_000)]);

        remaining = 0;
        await expect(client.listTools()).rejects.toBeInstanceOf(McpDeadlineReached);
        expect(answer).toHaveBeenCalledTimes(1);
    });

    it('waits at most two seconds for the server to end the session', async () => {
        const client = await connectThen(neverAnswers);

        await Promise.all([expect(client.close()).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(2_000)]);
    });
});
