import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';
import { z } from 'zod';
import { CliExit, type CliFieldIssue } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { cliProtocolValueSchema, type CliProtocolObject } from '../output/cli-output.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import type { McpTool, McpToolCallResult } from './mcp-client.ts';

/** Bound on tool-error text carried into a failure message. */
const MAX_TOOL_ERROR_TEXT_LENGTH = 2_000;

const toolInputSchema = z.record(z.string(), cliProtocolValueSchema);
const textContentSchema = z.object({ type: z.literal('text'), text: z.string() });

/**
 * How much care a tool call needs, read from the server's annotations.
 *
 * The MCP specification makes the hints advisory and sets the defaults used here: a tool with no
 * `readOnlyHint` is assumed to write, and a writing tool with no `destructiveHint` is assumed destructive.
 */
export type ToolEffect = 'read' | 'write' | 'destructive';

/** Classifies a tool by its annotations, assuming the cautious default wherever the server is silent. */
export function classifyToolEffect(tool: McpTool): ToolEffect {
    if (tool.annotations?.readOnlyHint === true) return 'read';
    return tool.annotations?.destructiveHint === false ? 'write' : 'destructive';
}

/** Finds a tool by exact name, or fails with the command that lists what exists. */
export function requireTool(tools: readonly McpTool[], name: string): McpTool {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool !== undefined) return tool;
    throw new CliExit(`The Modem MCP server has no tool named "${name.slice(0, 100)}"`, 4, {
        code: 'CLI_MCP_TOOL_UNKNOWN',
        nextStep: { action: 'list_tools', argv: ['modem', 'mcp', 'tools'] },
    });
}

/**
 * Resolves `--input`: a JSON object literal, `@file`, or `-` for stdin. Omitted, the input is `{}`.
 */
export async function readToolInput(io: CliIo, source: string | undefined): Promise<CliProtocolObject> {
    if (source === undefined) return {};
    let text: string;
    try {
        if (source === '-') text = await io.readStdin({ maxBytes: MAX_REQUEST_INPUT_BYTES });
        else if (source.startsWith('@')) text = await io.readFile(source.slice(1), { maxBytes: MAX_REQUEST_INPUT_BYTES });
        else text = source;
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw new CliExit('The tool input could not be read', 3, { code: 'CLI_INPUT_UNREADABLE', cause });
    }
    let decoded: z.infer<typeof cliProtocolValueSchema>;
    try {
        decoded = cliProtocolValueSchema.parse(JSON.parse(text));
    } catch (cause) {
        throw new CliExit('The tool input is not valid JSON', 3, { code: 'CLI_INPUT_INVALID_JSON', cause });
    }
    const input = toolInputSchema.safeParse(decoded);
    if (!input.success) throw new CliExit('The tool input must be a JSON object', 3, { code: 'CLI_INPUT_INVALID' });
    return input.data;
}

/**
 * Checks `input` against the tool's published input schema before anything is sent.
 *
 * A schema this CLI cannot compile is the server's problem, not the caller's: validation is skipped and
 * the server remains the authority. Returns whether the check ran.
 */
export function assertToolInputMatchesSchema(tool: McpTool, input: CliProtocolObject): boolean {
    if (tool.inputSchema === undefined) return false;
    const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: true });
    addFormats(ajv, { mode: 'full', formats: ['date-time', 'email', 'uri', 'uuid'] });
    let validate: ReturnType<typeof ajv.compile>;
    try {
        validate = ajv.compile(tool.inputSchema);
    } catch {
        return false;
    }
    if (validate(input)) return true;
    const fieldIssues: CliFieldIssue[] = (validate.errors ?? []).slice(0, 20).map((issue) => ({
        path: issue.instancePath === '' ? '/' : issue.instancePath,
        code: issue.keyword,
        message: issue.message ?? 'is invalid',
    }));
    throw new CliExit(`The input does not match the input schema of ${tool.name}`, 3, {
        code: 'CLI_INPUT_INVALID',
        fieldIssues,
        nextStep: { action: 'inspect_command_schema', argv: ['modem', 'mcp', 'describe', tool.name] },
    });
}

/** Joins the text blocks of a tool result; non-text content stays available in the structured result. */
export function collectToolText(result: McpToolCallResult): string {
    return result.content
        .flatMap((block) => {
            const text = textContentSchema.safeParse(block);
            return text.success ? [text.data.text] : [];
        })
        .join('\n');
}

/** Turns a tool-level failure (`isError: true`) into a CLI failure carrying the tool's own words. */
export function createToolError(toolName: string, result: McpToolCallResult): CliExit {
    const text = collectToolText(result).slice(0, MAX_TOOL_ERROR_TEXT_LENGTH);
    return new CliExit(text === '' ? `${toolName} reported an error` : `${toolName} reported an error: ${text}`, 1, {
        code: 'CLI_MCP_TOOL_ERROR',
        safeDetails:
            result.structuredContent === undefined ? { tool: toolName } : { tool: toolName, structured_content: result.structuredContent },
    });
}
