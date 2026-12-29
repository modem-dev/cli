/** The name a person knows each coding agent by, keyed by the host name commands take. */
const AGENT_NAMES = {
    claude: 'Claude Code',
    codex: 'Codex',
    cursor: 'Cursor',
    gemini: 'Gemini CLI',
    // `.agents/skills` is the folder several agents share, not one agent.
    agents: 'Other agents',
};

/** The name a person knows a host by. */
export function nameCodingAgent(host: keyof typeof AGENT_NAMES): string {
    return AGENT_NAMES[host];
}
