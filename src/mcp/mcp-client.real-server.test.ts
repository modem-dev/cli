import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CliFetch } from '../http/http-contracts.ts';
import { McpClient } from './mcp-client.ts';

/**
 * The client against the real MCP server library, in-process, served the way Modem's gateway serves it:
 * `createMcpHandler` from `@modelcontextprotocol/server` 2.4.0 (pinned to the gateway's version).
 *
 * The in-repo fake proves the client against the contract as this repository understands it; this proves
 * it against the library's own wire behaviour, including the fallback that serves 2025-era clients.
 */
function createRealServerFetch(options: Parameters<typeof createMcpHandler>[1]): CliFetch {
    const handler = createMcpHandler(() => {
        const server = new McpServer({ name: 'real-mcp-server', version: '1.2.3' });
        server.registerTool(
            'echo',
            {
                description: 'Echo the message back.',
                inputSchema: z.object({ message: z.string() }),
                outputSchema: z.object({ echoed: z.string() }),
                annotations: { readOnlyHint: true },
            },
            async ({ message }) => ({ content: [{ type: 'text', text: message }], structuredContent: { echoed: message } }),
        );
        server.registerTool(
            'remove_thing',
            {
                description: 'Remove a thing.',
                inputSchema: z.object({ id: z.string() }),
                annotations: { readOnlyHint: false, destructiveHint: true },
            },
            async () => ({ content: [{ type: 'text', text: 'cannot remove' }], isError: true }),
        );
        return server;
    }, options);
    return (input, init) => handler.fetch(new Request(input, init));
}

function connect(fetch: CliFetch): Promise<McpClient> {
    return McpClient.connect({
        fetch,
        credentialKind: 'api_key',
        url: new URL('https://mcp.modem.dev/mcp'),
        secrets: [],
        clientVersion: '9.9.9',
    });
}

describe('McpClient against @modelcontextprotocol/server createMcpHandler', () => {
    it.each([
        ['event-stream responses with keep-alives, as the gateway is configured', { responseMode: 'sse', keepAliveMs: 15_000 }],
        ['the default response mode', {}],
    ] as const)('initializes, lists tools and calls one over %s', async (_name, options) => {
        const client = await connect(createRealServerFetch(options));

        const tools = await client.listTools();
        const result = await client.callTool('echo', { message: 'hello' });
        await client.close();

        expect(client.server).toMatchObject({ name: 'real-mcp-server', version: '1.2.3' });
        expect(tools.map((tool) => tool.name)).toEqual(['echo', 'remove_thing']);
        expect(tools[0]).toMatchObject({
            description: 'Echo the message back.',
            inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
            annotations: { readOnlyHint: true },
        });
        expect(tools[1]?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
        expect(result).toEqual({ content: [{ type: 'text', text: 'hello' }], structuredContent: { echoed: 'hello' }, isError: false });
    });

    it('reads a tool-level error as a result', async () => {
        const client = await connect(createRealServerFetch({ responseMode: 'sse' }));

        expect(await client.callTool('remove_thing', { id: 'x' })).toMatchObject({
            isError: true,
            content: [{ type: 'text', text: 'cannot remove' }],
        });
    });

    it('surfaces the server rejection of arguments that do not match the tool schema', async () => {
        const client = await connect(createRealServerFetch({ responseMode: 'sse' }));

        const outcome = await client.callTool('echo', { message: 42 }).then(
            (result) => ({ rejected: result.isError }),
            (cause: Error) => ({ rejected: true, message: cause.message }),
        );

        expect(outcome.rejected).toBe(true);
    });

    it('fails with an upgrade-the-CLI error if the server stops serving 2025-era clients', async () => {
        // This is the configuration that would break the CLI: the gateway does not set it today.
        const failure = await connect(createRealServerFetch({ legacy: 'reject' })).catch((cause: Error) => cause);

        expect(failure).toMatchObject({
            code: 'CLI_MCP_PROTOCOL_UNSUPPORTED',
            exitCode: 1,
            message: 'The Modem MCP server no longer accepts the protocol version this CLI speaks; upgrade the CLI',
            safeDetails: { requested_protocol_version: '2025-06-18' },
        });
    });
});
