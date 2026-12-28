import { CliExit } from '../core/cli-errors.ts';
import { FakeModem } from '../testing/fake-modem.ts';
import { McpClient, McpRequestAborted, type McpClientOptions } from './mcp-client.ts';

const MCP_URL = new URL('https://mcp.modem.dev/mcp');

/** Connects straight to the fake with an API key, so these tests are about the protocol and nothing else. */
function connect(fake: FakeModem, overrides: Partial<McpClientOptions> = {}): Promise<McpClient> {
    return McpClient.connect({
        fetch: (input, init) => {
            const headers = new Headers(init?.headers);
            headers.set('Authorization', `Bearer ${fake.apiKey}`);
            return fake.fetch(input, { ...init, headers });
        },
        url: MCP_URL,
        secrets: [fake.apiKey],
        clientVersion: '9.9.9',
        ...overrides,
    });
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

    it('maps 401 to sign-in required', async () => {
        const fake = new FakeModem();

        const failure = McpClient.connect({
            fetch: fake.fetch,
            url: MCP_URL,
            secrets: [],
            clientVersion: '9.9.9',
        });

        await expect(failure).rejects.toMatchObject({
            code: 'CLI_AUTH_REQUIRED',
            exitCode: 2,
            nextStep: { action: 'authenticate', argv: ['modem', 'auth', 'login'] },
        });
    });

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

    it('turns an abort from the caller into McpRequestAborted', async () => {
        const fake = new FakeModem();
        const controller = new AbortController();
        const client = await connect(fake, {
            signal: controller.signal,
            fetch: async (_input, init) => {
                if (init?.signal?.aborted === true) throw new DOMException('aborted', 'AbortError');
                return fake.fetch(_input, {
                    ...init,
                    headers: { ...Object.fromEntries(new Headers(init?.headers)), Authorization: `Bearer ${fake.apiKey}` },
                });
            },
        });
        controller.abort();

        await expect(client.listTools()).rejects.toBeInstanceOf(McpRequestAborted);
    });
});
