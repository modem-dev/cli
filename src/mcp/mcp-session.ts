import { resolveCliSession, type CliSession } from '../auth/cli-session.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { McpClient, type McpClientOptions } from './mcp-client.ts';

/** A connected MCP client and the session whose credentials it sends. */
export interface McpConnection {
    readonly client: McpClient;
    readonly session: CliSession;
}

/**
 * Connects to the Modem MCP server as the signed-in person (or the environment API key).
 *
 * The session's `fetch` owns authentication: it attaches the token, refreshes ahead of
 * expiry, and retries once after a 401. The MCP client never sees a credential.
 */
export async function connectToModemMcp(
    dependencies: CliCommandDependencies,
    options: Pick<McpClientOptions, 'onProgress' | 'signal'> = {},
): Promise<McpConnection> {
    const session = await resolveCliSession(dependencies);
    const client = await McpClient.connect({
        fetch: session.fetch,
        url: session.mcpUrl,
        secrets: session.secrets,
        clientVersion: MODEM_CLI_VERSION,
        ...options,
    });
    return { client, session };
}
