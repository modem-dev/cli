import { z } from 'zod';
import type { CliCommandResult } from '../core/cli-io.ts';
import { TEST_CLI_HOME, type TestCliCommandCall } from '../core/test-cli-io.ts';

/**
 * A stand-in for the `claude` binary's `mcp add` and `mcp remove` at user scope, for tests.
 *
 * It changes the fake `~/.claude.json` the way the real binary was observed to (claude 2.1.347): user-scope
 * servers at top-level `mcpServers.<name>`, an HTTP server stored as `{"type":"http","url":...}`, exit 1 when
 * adding a name that exists or removing one that does not. `pnpm test:hosts` checks the same behaviour
 * against the real binary.
 */

/** Where the fake binary keeps user-scope servers: Claude Code's user configuration under the test home. */
export const FAKE_CLAUDE_CONFIG_PATH = `${TEST_CLI_HOME}/.claude.json`;

const documentSchema = z.record(z.string(), z.json());

/** Handles one `claude mcp add|remove --scope user` call; any other command is left to the caller (undefined). */
export function runFakeClaude(call: TestCliCommandCall, files: Map<string, string>): CliCommandResult | undefined {
    if (call.command !== 'claude' || call.args[0] !== 'mcp') return undefined;
    const document = documentSchema.parse(JSON.parse(files.get(FAKE_CLAUDE_CONFIG_PATH) ?? '{}'));
    const servers = documentSchema.parse(document.mcpServers ?? {});
    const name = call.args[1] === 'add' ? call.args.at(-2) : call.args.at(-1);
    if (name === undefined) return undefined;
    const write = (next: z.infer<typeof documentSchema>): void => {
        files.set(FAKE_CLAUDE_CONFIG_PATH, JSON.stringify({ ...document, mcpServers: next }, null, 2));
    };
    if (call.args[1] === 'add') {
        if (servers[name] !== undefined) return { code: 1, stdout: '', stderr: `MCP server ${name} already exists in user config` };
        const url = call.args.at(-1) ?? '';
        write({ ...servers, [name]: { type: 'http', url } });
        return { code: 0, stdout: `Added HTTP MCP server ${name} with URL: ${url} to user config\n`, stderr: '' };
    }
    if (call.args[1] === 'remove') {
        if (servers[name] === undefined) return { code: 1, stdout: '', stderr: `No MCP server named "${name}" in user scope` };
        write(Object.fromEntries(Object.entries(servers).filter(([key]) => key !== name)));
        return { code: 0, stdout: `Removed MCP server ${name} from user config\n`, stderr: '' };
    }
    return undefined;
}
