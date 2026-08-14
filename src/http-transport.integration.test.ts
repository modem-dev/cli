import { createServer, type RequestListener, type Server } from 'node:http';
import { once } from 'node:events';
import { sendApiRequest } from './http-transport.ts';

/** Starts a loopback HTTP server and returns its URL plus deterministic teardown. */
async function startLoopbackServer(handler: RequestListener): Promise<{ server: Server; url: URL }> {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Loopback test server did not expose a TCP port');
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

    it('honors caller cancellation after response headers while the body is still streaming', async () => {
        const { server, url } = await startLoopbackServer((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.write('first');
        });
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), 20);
        try {
            await expect(sendApiRequest(fetch, url, { signal: controller.signal })).rejects.toMatchObject({
                code: 'CLI_NETWORK_RESPONSE_READ_FAILED',
            });
        } finally {
            clearTimeout(abortTimer);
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
});
