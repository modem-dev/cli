import type { CliIo } from './cli-io.ts';

/** A coding agent this CLI can recognise from its environment; `other` is the generic `AI_AGENT` marker. */
export type AgentHost = 'claude' | 'cursor' | 'codex' | 'gemini' | 'other';

/** Environment variables coding agents set for the commands they run, most specific first. */
const AGENT_ENVIRONMENT_MARKERS: readonly (readonly [string, AgentHost])[] = [
    ['CLAUDECODE', 'claude'],
    ['CURSOR_AGENT', 'cursor'],
    ['CODEX_SANDBOX', 'codex'],
    ['GEMINI_CLI', 'gemini'],
    ['AI_AGENT', 'other'],
];

/** The coding agent running this command, or undefined when nothing in the environment says there is one. */
export function detectAgentHost(io: CliIo): AgentHost | undefined {
    return AGENT_ENVIRONMENT_MARKERS.find(([name]) => Boolean(io.env[name]?.trim()))?.[1];
}

/**
 * True when a person is typing at a terminal and reading its output. A coding agent is not one even on a
 * terminal: it cannot answer a prompt.
 */
export function isPersonAtTerminal(io: CliIo): boolean {
    return io.stdinIsTTY && io.stdoutIsTTY && detectAgentHost(io) === undefined;
}

/** True when a command may ask a person instead of failing for a missing argument: no machine format was asked for. */
export function canAskPerson(io: CliIo, format: string | undefined): boolean {
    return format === undefined && isPersonAtTerminal(io);
}
