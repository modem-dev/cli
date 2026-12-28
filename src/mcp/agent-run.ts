import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { McpClient, McpToolCallResult } from './mcp-client.ts';
import { collectToolText, createToolError } from './tool-call.ts';

/** The tools that make up the Modem agent's run lifecycle on the MCP server. */
export const AGENT_INVOKE_TOOL = 'modem_agent_invoke';
const AGENT_SEND_MESSAGE_TOOL = 'modem_agent_send_message';
const AGENT_GET_RUN_TOOL = 'modem_agent_get_run';
const AGENT_CANCEL_RUN_TOOL = 'modem_agent_cancel_run';
/** The longest the server holds one `modem_agent_get_run` open. */
const AGENT_MAX_WAIT_SECONDS = 25;

const runHandleSchema = z.object({ conversation_id: z.string().min(1), run_id: z.string().min(1) });

const runStateSchema = runHandleSchema.extend({
    // A status this CLI does not know yet is kept as text and treated as still working, not as a failure.
    status: z.string(),
    result: z.object({ text: z.string() }).optional(),
    error: z.object({ code: z.string().optional(), message: z.string(), retryable: z.boolean().optional() }).optional(),
});

/** Names one agent run: both ids are needed to read, continue or cancel it. */
export type AgentRunHandle = z.infer<typeof runHandleSchema>;
/** A run's state as `modem_agent_get_run` reports it. */
export type AgentRunState = z.infer<typeof runStateSchema>;

/** Starts a run in a new conversation, or continues `conversationId` with a follow-up message. */
export async function startAgentRun(
    client: McpClient,
    prompt: string,
    idempotencyKey: string,
    conversationId: string | undefined,
): Promise<AgentRunHandle> {
    const toolName = conversationId === undefined ? AGENT_INVOKE_TOOL : AGENT_SEND_MESSAGE_TOOL;
    const input =
        conversationId === undefined
            ? { prompt, idempotency_key: idempotencyKey }
            : { conversation_id: conversationId, prompt, idempotency_key: idempotencyKey };
    const result = await client.callTool(toolName, input);
    if (result.isError) throw createToolError(toolName, result);
    return parseStructured(toolName, result, runHandleSchema);
}

/** Reads a run once, letting the server hold the request up to `waitSeconds` for it to finish. */
export async function readAgentRun(client: McpClient, handle: AgentRunHandle, waitSeconds: number): Promise<AgentRunState> {
    const input = {
        conversation_id: handle.conversation_id,
        run_id: handle.run_id,
        wait_seconds: Math.max(0, Math.min(AGENT_MAX_WAIT_SECONDS, Math.floor(waitSeconds))),
    };
    const result = await client.callTool(AGENT_GET_RUN_TOOL, input, true);
    if (result.isError) throw createToolError(AGENT_GET_RUN_TOOL, result);
    const state = parseStructured(AGENT_GET_RUN_TOOL, result, runStateSchema);
    // Older servers put the answer only in the text content; keep it rather than report an empty answer.
    if (state.status === 'completed' && state.result === undefined) return { ...state, result: { text: collectToolText(result) } };
    return state;
}

/** Asks the server to cancel a run, which is safe to repeat; returns the status it reports (`cancelled` or `already_terminal`). */
export async function cancelAgentRun(client: McpClient, handle: AgentRunHandle): Promise<string> {
    const input = { conversation_id: handle.conversation_id, run_id: handle.run_id };
    const result = await client.callTool(AGENT_CANCEL_RUN_TOOL, input, true);
    if (result.isError) throw createToolError(AGENT_CANCEL_RUN_TOOL, result);
    return parseStructured(AGENT_CANCEL_RUN_TOOL, result, z.object({ status: z.string() })).status;
}

function parseStructured<Output>(toolName: string, result: McpToolCallResult, schema: z.ZodType<Output>): Output {
    const parsed = schema.safeParse(result.structuredContent);
    if (parsed.success) return parsed.data;
    throw new CliExit(`${toolName} returned a result this CLI cannot read`, 1, { code: 'CLI_MCP_RESPONSE_INVALID' });
}
