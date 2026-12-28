import { resolveCliSession } from '../auth/cli-session.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { McpClient, type McpClientOptions } from './mcp-client.ts';

/**
 * Connects to the Modem MCP server as the signed-in person (or the environment API key), runs `use`, and ends the
 * MCP session however `use` ended. Write the command's result inside `use`: ending the session may take a moment,
 * and the result must not wait for it.
 *
 * The session's `fetch` owns authentication: it attaches the token, refreshes ahead of
 * expiry, and retries once after a 401. The MCP client never sees a credential.
 */
export async function withModemMcp<Result>(
    dependencies: CliCommandDependencies,
    options: Pick<McpClientOptions, 'onProgress' | 'remainingMs'>,
    use: (client: McpClient) => Promise<Result>,
): Promise<Result> {
    const session = await resolveCliSession(dependencies);
    const client = await McpClient.connect({
        fetch: session.fetch,
        credentialKind: session.kind,
        url: session.mcpUrl,
        secrets: session.secrets,
        clientVersion: MODEM_CLI_VERSION,
        ...options,
    });
    try {
        return await use(client);
    } finally {
        await client.close();
    }
}
