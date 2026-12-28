import { Ajv, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';
import { z } from 'zod';
import { CliExit, type CliFieldIssue, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { cliProtocolValueSchema, type CliProtocolObject } from '../output/cli-output.ts';
import { renderGenericText } from '../output/text-render.ts';
import { readJsonObjectInput } from '../request/json-object-input.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import type { McpTool, McpToolCallResult } from './mcp-client.ts';

/** Bound on tool-error text carried into a failure message. */
const MAX_TOOL_ERROR_TEXT_LENGTH = 2_000;

const toolInputSchema = z.record(z.string(), cliProtocolValueSchema);
const textContentSchema = z.object({ type: z.literal('text'), text: z.string() });
/** The fields of any content block that say what it is; `data` and `blob` are base64. */
const contentDescriptionSchema = z.object({
    uri: z.string().optional().catch(undefined),
    mimeType: z.string().optional().catch(undefined),
    size: z.number().optional().catch(undefined),
    data: z.string().optional().catch(undefined),
    blob: z.string().optional().catch(undefined),
    text: z.string().optional().catch(undefined),
});
const contentBlockSchema = contentDescriptionSchema.extend({
    type: z.string().catch('content'),
    resource: contentDescriptionSchema.optional().catch(undefined),
});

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

/** Resolves the `--input` of a call to `toolName`. Omitted, the input is `{}`. */
export async function readToolInput(io: CliIo, toolName: string, source: string | undefined): Promise<CliProtocolObject> {
    if (source === undefined) return {};
    return readJsonObjectInput(io, source, toolInputSchema, describeToolNextStep(toolName));
}

/** The command that shows a tool's input schema. */
function describeToolNextStep(toolName: string): CliNextStep {
    return { action: 'inspect_command_schema', argv: ['modem', 'mcp', 'describe', toolName] };
}

/** What checking an input before sending it established. `valid` is null when no check could run. */
export type ToolInputValidation =
    | { readonly valid: true; readonly checked_against_schema: true }
    | { readonly valid: null; readonly checked_against_schema: false; readonly skipped: 'no_schema' | 'schema_unsupported' };

const draft07SchemaSchema = z.object({ $schema: z.string().regex(/^https?:\/\/json-schema\.org\/draft-07\/schema#?$/u) });

/**
 * Checks `input` against the tool's published input schema before anything is sent: JSON Schema draft-07 when
 * the schema says so, otherwise 2020-12, the default the MCP specification sets.
 *
 * A schema this CLI cannot compile is the server's problem, not the caller's: validation is skipped, the
 * result says so, and the server remains the authority.
 */
export function assertToolInputMatchesSchema(tool: McpTool, input: CliProtocolObject): ToolInputValidation {
    if (tool.inputSchema === undefined) return { valid: null, checked_against_schema: false, skipped: 'no_schema' };
    const Validator = draft07SchemaSchema.safeParse(tool.inputSchema).success ? Ajv : Ajv2020;
    const ajv = new Validator({ allErrors: true, strict: false, validateFormats: true });
    addFormats(ajv, { mode: 'full', formats: ['date-time', 'email', 'uri', 'uuid'] });
    let validate: ValidateFunction;
    try {
        validate = ajv.compile(tool.inputSchema);
    } catch {
        return { valid: null, checked_against_schema: false, skipped: 'schema_unsupported' };
    }
    if (validate(input)) return { valid: true, checked_against_schema: true };
    const fieldIssues: CliFieldIssue[] = (validate.errors ?? []).slice(0, 20).map((issue) => ({
        path: issue.instancePath === '' ? '/' : issue.instancePath,
        code: issue.keyword,
        message: issue.message ?? 'is invalid',
    }));
    throw new CliExit(`The input does not match the input schema of ${tool.name}`, 3, {
        code: 'CLI_INPUT_VALIDATION_FAILED',
        fieldIssues,
        nextStep: describeToolNextStep(tool.name),
    });
}

/**
 * Renders a tool result for a person: its text, and one line for each block that is not text. A result with no
 * text also shows its structured content, which otherwise only repeats the text.
 */
export function renderToolResult(result: McpToolCallResult): string {
    const blocks = result.content.map((block) => {
        const text = textContentSchema.safeParse(block);
        return text.success ? text.data.text : describeContentBlock(block);
    });
    const structured = collectToolText(result) === '' ? renderGenericText(result.structuredContent) : '';
    return [...blocks, structured].filter((part) => part !== '').join('\n');
}

/** Describes an image, audio clip or resource in one line: `[image: image/png, 1024 bytes]`. */
function describeContentBlock(block: CliProtocolObject): string {
    const { type, resource, ...own } = contentBlockSchema.parse(block);
    const { uri, mimeType, size, data, blob, text } = resource ?? own;
    const base64 = data ?? blob;
    const bytes = base64 !== undefined ? Buffer.byteLength(base64, 'base64') : text !== undefined ? Buffer.byteLength(text) : size;
    const facts = [uri, mimeType, bytes === undefined ? undefined : `${bytes} bytes`].filter((fact) => fact !== undefined);
    return renderTerminalSafeText(`[${facts.length === 0 ? type : `${type}: ${facts.join(', ')}`}]`);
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
