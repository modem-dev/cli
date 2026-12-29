import path from 'node:path';
import { inspectSkillInstallation, type SkillHost } from '../commands/skill-command.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { resolveHomeDirectory } from '../core/home-directory.ts';
import { inspectMcpHost, type McpHost, type McpHostEntryState } from '../mcp/host-config.ts';
import type { ChecklistItem } from '../output/checklist-prompt.ts';

/**
 * What the interactive setup offers for each coding agent.
 *
 * An agent counts as found on this machine when its directory exists in the home directory, which every one of
 * them creates the first time it runs. A found agent without the skill or the server is suggested, one that has
 * it is shown as done, and something the CLI did not write there is offered but never suggested.
 */

const AGENT_NAMES = {
    claude: 'Claude Code',
    codex: 'Codex',
    cursor: 'Cursor',
    gemini: 'Gemini CLI',
    // `.agents/skills` is the folder several agents share, not one agent.
    agents: 'Other agents',
} satisfies Record<SkillHost, string>;

/** The order the setup lists agents in: by name, with the shared folder last. */
const SKILL_HOST_ORDER: readonly SkillHost[] = ['claude', 'codex', 'cursor', 'gemini', 'agents'];
const MCP_HOST_ORDER: readonly McpHost[] = ['claude', 'codex', 'cursor'];

/** The name a person knows a host by. */
export function nameCodingAgent(host: SkillHost): string {
    return AGENT_NAMES[host];
}

/** One row per place the skill can be installed for this person; none when there is no home directory. */
export async function listSkillChoices(dependencies: CliCommandDependencies): Promise<ChecklistItem[]> {
    const items: ChecklistItem[] = [];
    for (const host of SKILL_HOST_ORDER) {
        const installation = await inspectSkillInstallation('user', host, dependencies);
        if (installation.path === null) continue;
        const isFound = await pathExists(dependencies.io, path.dirname(path.dirname(installation.path)));
        const base = { value: host, label: AGENT_NAMES[host] };
        const found = host === 'agents' ? '~/.agents/skills' : isFound ? 'found' : 'not found';
        switch (installation.status) {
            case 'linked':
            case 'copied':
                items.push({ ...base, done: true, note: 'installed' });
                break;
            case 'outdated_copy':
                items.push({ ...base, suggested: true, note: `update from ${installation.version ?? 'an older CLI'}` });
                break;
            case 'missing':
                items.push({ ...base, suggested: isFound, note: found });
                break;
            case 'stale_link':
            case 'conflict':
                // A link to nothing is replaced by an install; anything else there is refused.
                if (installation.target_missing === true) items.push({ ...base, suggested: true, note: 'replaces a broken link' });
                else items.push({ ...base, note: 'something else is at that path' });
                break;
        }
    }
    return items;
}

/** One row per coding agent the MCP server can be registered with for this person. */
export async function listMcpChoices(io: CliIo, mcpUrl: URL): Promise<ChecklistItem[]> {
    const home = resolveHomeDirectory(io);
    const items: ChecklistItem[] = [];
    for (const host of MCP_HOST_ORDER) {
        let state: McpHostEntryState;
        try {
            ({ state } = await inspectMcpHost(io, host, 'user', mcpUrl));
        } catch (cause) {
            // A configuration that cannot be located, as without a home directory, is not offered.
            if (!(cause instanceof CliExit)) throw cause;
            continue;
        }
        const isFound = home !== undefined && (await pathExists(io, path.join(home, `.${host}`)));
        const base = { value: host, label: AGENT_NAMES[host] };
        switch (state) {
            case 'installed':
                items.push({ ...base, done: true, note: 'registered' });
                break;
            case 'absent':
                items.push({ ...base, suggested: isFound, note: isFound ? 'found' : 'not found' });
                break;
            case 'incomplete':
                items.push({ ...base, suggested: true, note: 'registered, but not loaded' });
                break;
            case 'different_url':
                items.push({ ...base, note: 'registered with another URL' });
                break;
            case 'conflict':
                items.push({ ...base, note: 'has its own modem entry' });
                break;
            case 'unreadable':
            case 'manual':
            case 'unconfirmed':
                items.push({ ...base, note: 'its configuration could not be read' });
                break;
        }
    }
    return items;
}

async function pathExists(io: CliIo, target: string): Promise<boolean> {
    return (await io.inspectPath(target)).kind !== 'missing';
}
