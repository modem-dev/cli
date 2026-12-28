import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sendApiRequest } from './http-transport.ts';

/** Narrows a listening server address to the TCP shape required to construct its loopback URL. */
function isTcpServerAddress(address: AddressInfo | string | null): address is AddressInfo {
    return address !== null && Object(address) === address && Object.hasOwn(Object(address), 'port');
}

/** Starts a loopback HTTP server and returns its URL plus deterministic teardown. */
async function startLoopbackServer(handler: RequestListener): Promise<{ server: Server; url: URL }> {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!isTcpServerAddress(address)) {
        server.close();
        throw new Error('Loopback server invariant failed: expected a TCP address after listening');
    }
    return { server, url: new URL(`http://127.0.0.1:${address.port}/`) };
}

/** Closes a loopback server including connections cancelled by response limit tests. */
async function closeLoopbackServer(server: Server): Promise<void> {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
}

describe('HTTP transport loopback integration', () => {
    it('cancels a real socket response when the body crosses the byte limit', async () => {
        const { server, url } = await startLoopbackServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end('0123456789');
        });
        try {
            await expect(sendApiRequest(fetch, url, {}, { maximumBodyBytes: 4 })).rejects.toMatchObject({
                code: 'CLI_HTTP_RESPONSE_TOO_LARGE',
            });
        } finally {
            await closeLoopbackServer(server);
        }
    });

    it('does not write an overflowing chunk from a multi-chunk streamed socket response', async () => {
        // Chunks that are already buffered when the client reads arrive as one, so the server holds the
        // overflowing chunk back until the sink has received the first.
        let sendOverflowingChunk: (() => void) | undefined;
        const { server, url } = await startLoopbackServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            response.write('12');
            sendOverflowingChunk = () => response.write('345');
        });
        const writtenChunks: Uint8Array[] = [];
        try {
            await expect(
                sendApiRequest(
                    fetch,
                    url,
                    {},
                    {
                        maximumBodyBytes: 4,
                        successfulBodyWriter: async (chunk) => {
                            writtenChunks.push(chunk.slice());
                            sendOverflowingChunk?.();
                        },
                    },
                ),
            ).rejects.toMatchObject({ code: 'CLI_HTTP_RESPONSE_TOO_LARGE' });
            expect(Buffer.concat(writtenChunks.map((chunk) => Buffer.from(chunk))).toString('utf8')).toBe('12');
        } finally {
            await closeLoopbackServer(server);
        }
    });

    it('honors caller cancellation after response headers while the body is still streaming', async () => {
        const { server, url } = await startLoopbackServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.write('first');
        });
        const controller = new AbortController();
        // Aborting from the sink puts the cancellation after the headers and the first chunk, never before.
        const successfulBodyWriter = async (): Promise<void> => controller.abort();
        try {
            await expect(sendApiRequest(fetch, url, { signal: controller.signal }, { successfulBodyWriter })).rejects.toMatchObject({
                code: 'CLI_NETWORK_RESPONSE_READ_FAILED',
            });
        } finally {
            await closeLoopbackServer(server);
        }
    });

    it('times out a real response body that stops producing chunks', async () => {
        const { server, url } = await startLoopbackServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.write('first');
        });
        try {
            await expect(sendApiRequest(fetch, url, {}, { bodyIdleTimeoutMs: 20 })).rejects.toMatchObject({
                code: 'CLI_HTTP_BODY_TIMEOUT',
            });
        } finally {
            await closeLoopbackServer(server);
        }
    });

    it('enforces a total body deadline even while a real response keeps producing chunks', async () => {
        let chunkTimer: NodeJS.Timeout | undefined;
        const { server, url } = await startLoopbackServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.write('first');
            chunkTimer = setInterval(() => response.write('next'), 10);
            response.on('close', () => {
                if (chunkTimer !== undefined) clearInterval(chunkTimer);
            });
        });
        try {
            await expect(sendApiRequest(fetch, url, {}, { bodyIdleTimeoutMs: 100, bodyTotalTimeoutMs: 35 })).rejects.toMatchObject({
                code: 'CLI_HTTP_BODY_TOTAL_TIMEOUT',
            });
        } finally {
            if (chunkTimer !== undefined) clearInterval(chunkTimer);
            await closeLoopbackServer(server);
        }
    });
});
