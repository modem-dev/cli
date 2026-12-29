import { createTestCliIo } from '../core/test-cli-io.ts';
import { listMcpChoices, listSkillChoices } from './coding-agents.ts';

const MCP_URL = new URL('https://mcp.modem.dev/mcp');

describe('what the setup offers for coding agents, without a home directory', () => {
    it('offers no place to install the skill and no agent to register with', async () => {
        const io = createTestCliIo();

        expect(await listSkillChoices({ io, fetchImplementation: fetch })).toEqual([]);
        expect(await listMcpChoices(io, MCP_URL)).toEqual([]);
    });

    it('still offers an agent whose configuration is somewhere it names, without calling it found', async () => {
        const io = createTestCliIo({ env: { CODEX_HOME: '/srv/codex' } });

        expect(await listMcpChoices(io, MCP_URL)).toEqual([{ value: 'codex', label: 'Codex', suggested: false, note: 'not found' }]);
    });
});
