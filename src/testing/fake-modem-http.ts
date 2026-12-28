import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { FakeModem } from './fake-modem.ts';

/** A {@link FakeModem} listening on a loopback port, for tests that run the built CLI as a subprocess. */
export interface FakeModemHttpServer {
    readonly fake: FakeModem;
    readonly origin: string;
    /** The three endpoint overrides that point a CLI process at this server. */
    readonly env: { readonly MODEM_APP_URL: string; readonly MODEM_API_URL: string; readonly MODEM_MCP_URL: string };
    close(): Promise<void>;
}

/** Starts the fake on 127.0.0.1 at a port the OS picks. */
export async function startFakeModemHttpServer(): Promise<FakeModemHttpServer> {
    const fake = new FakeModem();
    const server: Server = createServer((incoming, outgoing) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('end', () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(incoming.headers)) {
                if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
            }
            const method = incoming.method ?? 'GET';
            const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks);
            const request = new Request(new URL(incoming.url ?? '/', `http://${incoming.headers.host ?? '127.0.0.1'}`), {
                method,
                headers,
                body,
            });
            void fake
                .handle(request)
                .then(async (response) => {
                    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
                    outgoing.end(Buffer.from(await response.arrayBuffer()));
                })
                .catch(() => {
                    outgoing.writeHead(500);
                    outgoing.end();
                });
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || !isAddressInfo(address)) throw new Error('The fake Modem server did not bind a TCP port');
    const origin = `http://127.0.0.1:${address.port}`;
    return {
        fake,
        origin,
        env: { MODEM_APP_URL: origin, MODEM_API_URL: `${origin}/v1`, MODEM_MCP_URL: `${origin}/mcp` },
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}

/** A TCP listener reports an address record; a pipe or socket path reports a string. */
function isAddressInfo(address: AddressInfo | string): address is AddressInfo {
    return !z.string().safeParse(address).success;
}
