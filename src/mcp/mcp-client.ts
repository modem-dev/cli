import { z } from 'zod';
import { createCredentialAuthRequired } from '../auth/cli-config.ts';
import { CliExit, type CliExitCode } from '../core/cli-errors.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import { cliProtocolValueSchema, type CliProtocolObject, type CliProtocolValue } from '../output/cli-output.ts';
import {
    parseDecodedJsonText,
    redactDecodedJsonSecrets,
    redactKnownSecretText,
    type DecodedJsonValue,
} from '../safety/secret-redaction.ts';
import { readServerSentEvents, ServerSentEventLimitError } from './sse.ts';

/**
 * A minimal Model Context Protocol client for one job: list a remote server's tools and call them over
 * Streamable HTTP. It speaks JSON-RPC 2.0 directly rather than through the official SDK; `docs/DESIGN.md`
 * records why. Everything it needs from the outside world is the injected `fetch`.
 *
 * What it implements of the transport: `initialize` with protocol version negotiation, the
 * `notifications/initialized` acknowledgement, `MCP-Protocol-Version` and `Mcp-Session-Id` headers, JSON and
 * `text/event-stream` responses (progress notifications are surfaced, server-to-client requests are refused),
 * cursor pagination of `tools/list`, one re-initialize when a session has expired, and session termination.
 */

/** The protocol revision this client asks for. */
export const MCP_REQUESTED_PROTOCOL_VERSION = '2025-06-18';
/** Revisions whose `tools/list` and `tools/call` wire format this client reads correctly. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26'];
/** JSON-RPC error code the MCP server library answers `initialize` with when it serves no version the client offers. */
const MCP_UNSUPPORTED_PROTOCOL_VERSION_CODE = -32022;
/** Largest response body (JSON or event stream) the client reads into memory. */
const MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;
/** A response that sends no bytes for this long is abandoned; long-polling tools answer or keep-alive well within it. */
const MCP_IDLE_TIMEOUT_MS = 90_000;
/** Bound on `tools/list` pages followed, so a server that never ends its cursor cannot loop the CLI. */
const MAX_TOOL_LIST_PAGES = 50;
/** Bound on server-supplied text carried into an error message. */
const MAX_ERROR_TEXT_LENGTH = 500;

const jsonObjectSchema = z.record(z.string(), cliProtocolValueSchema);

const toolAnnotationsSchema = z.object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
});

const toolSchema = z.object({
    name: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
    inputSchema: jsonObjectSchema.optional(),
    outputSchema: jsonObjectSchema.optional(),
    annotations: toolAnnotationsSchema.optional(),
});

/** One tool as the server describes it in `tools/list`. */
export type McpTool = z.infer<typeof toolSchema>;

const toolListResultSchema = z.object({ tools: z.array(z.unknown()), nextCursor: z.string().optional() });

const toolCallResultSchema = z.object({
    content: z.array(jsonObjectSchema).optional(),
    structuredContent: jsonObjectSchema.optional(),
    isError: z.boolean().optional(),
});

/** The result of one `tools/call`, as the server returned it. */
export interface McpToolCallResult {
    readonly content: readonly CliProtocolObject[];
    readonly structuredContent?: CliProtocolObject;
    readonly isError: boolean;
}

const initializeResultSchema = z.object({
    protocolVersion: z.string(),
    serverInfo: z.object({ name: z.string(), version: z.string().optional(), title: z.string().optional() }).optional(),
    instructions: z.string().optional(),
});

const rpcIdSchema = z.union([z.string(), z.number()]);
const rpcResponseSchema = z.object({
    jsonrpc: z.literal('2.0'),
    id: rpcIdSchema.nullable(),
    result: cliProtocolValueSchema.optional(),
    error: z.object({ code: z.number(), message: z.string(), data: cliProtocolValueSchema.optional() }).optional(),
});
const rpcInboundRequestSchema = z.object({
    jsonrpc: z.literal('2.0'),
    id: rpcIdSchema.optional(),
    method: z.string(),
    params: cliProtocolValueSchema.optional(),
});
const progressParamsSchema = z.object({ message: z.string().optional(), progress: z.number().optional(), total: z.number().optional() });
const logParamsSchema = z.object({ data: cliProtocolValueSchema.optional() });

/** What the server said about itself when the session was initialized. */
export interface McpServerIdentity {
    readonly protocolVersion: string;
    readonly name?: string;
    readonly version?: string;
    readonly instructions?: string;
}

/** Everything the client needs from its caller. */
export interface McpClientOptions {
    /** An authenticated fetch (a session's): it adds credentials and retries once after refreshing on a 401. */
    readonly fetch: CliFetch;
    readonly url: URL;
    /** Live list of credential values to redact from anything the server sends back. */
    readonly secrets: readonly string[];
    readonly clientVersion: string;
    /** Receives progress and log text the server streams while a call runs. */
    readonly onProgress?: (text: string) => void;
    /** Aborts the request in flight; the caller decides what an interrupt means. */
    readonly signal?: AbortSignal;
}

/** A connected MCP session. */
export class McpClient {
    readonly #options: McpClientOptions;
    #identity: McpServerIdentity;
    #sessionId: string | undefined;
    #nextRequestId = 1;

    private constructor(options: McpClientOptions, identity: McpServerIdentity, sessionId: string | undefined) {
        this.#options = options;
        this.#identity = identity;
        this.#sessionId = sessionId;
    }

    /** Opens a session: negotiates the protocol version and acknowledges initialization. */
    static async connect(options: McpClientOptions): Promise<McpClient> {
        const client = new McpClient(options, { protocolVersion: MCP_REQUESTED_PROTOCOL_VERSION }, undefined);
        await client.#initialize();
        return client;
    }

    /** What the server reported about itself at initialization. */
    get server(): McpServerIdentity {
        return this.#identity;
    }

    /** Lists every tool the server offers this caller, following pagination cursors to the end. */
    async listTools(): Promise<McpTool[]> {
        const tools: McpTool[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
            const result = toolListResultSchema.safeParse(await this.#request('tools/list', cursor === undefined ? {} : { cursor }));
            if (!result.success) throw createResponseInvalid('The MCP server returned an unrecognized tool list');
            for (const candidate of result.data.tools) {
                // A tool this client cannot read is skipped, not fatal: the rest of the list is still usable.
                const tool = toolSchema.safeParse(candidate);
                if (tool.success) tools.push(tool.data);
            }
            cursor = result.data.nextCursor;
            if (cursor === undefined || cursor === '') return tools;
        }
        throw createResponseInvalid('The MCP server did not finish listing its tools');
    }

    /** Calls one tool. A tool-level failure comes back as `isError: true`, not as a thrown error. */
    async callTool(name: string, toolArguments: CliProtocolObject): Promise<McpToolCallResult> {
        const result = toolCallResultSchema.safeParse(await this.#request('tools/call', { name, arguments: toolArguments }));
        if (!result.success) throw createResponseInvalid('The MCP server returned an unrecognized tool result');
        const callResult: McpToolCallResult = { content: result.data.content ?? [], isError: result.data.isError === true };
        return result.data.structuredContent === undefined
            ? callResult
            : { ...callResult, structuredContent: result.data.structuredContent };
    }

    /** Ends the server-side session when there is one. Best effort: a server may not support termination. */
    async close(): Promise<void> {
        if (this.#sessionId === undefined) return;
        try {
            const response = await this.#options.fetch(this.#options.url, { method: 'DELETE', headers: this.#headers() });
            await response.body?.cancel().catch(() => undefined);
        } catch {
            // The session expires on its own; nothing a caller could do about a failed goodbye.
        }
        this.#sessionId = undefined;
    }

    async #initialize(): Promise<void> {
        this.#sessionId = undefined;
        const exchange = await this.#send('initialize', {
            protocolVersion: MCP_REQUESTED_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'modem-cli', version: this.#options.clientVersion },
        });
        const result = initializeResultSchema.safeParse(exchange.result);
        if (!result.success) throw createResponseInvalid('The MCP server returned an unrecognized initialize result');
        if (!MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(result.data.protocolVersion)) {
            throw new CliExit(
                `The MCP server speaks protocol ${result.data.protocolVersion}, which this CLI does not support; upgrade the CLI`,
                1,
                {
                    code: 'CLI_MCP_PROTOCOL_UNSUPPORTED',
                    safeDetails: { server_protocol_version: result.data.protocolVersion, supported: [...MCP_SUPPORTED_PROTOCOL_VERSIONS] },
                },
            );
        }
        let identity: McpServerIdentity = { protocolVersion: result.data.protocolVersion };
        if (result.data.serverInfo?.name !== undefined) identity = { ...identity, name: result.data.serverInfo.name };
        if (result.data.serverInfo?.version !== undefined) identity = { ...identity, version: result.data.serverInfo.version };
        if (result.data.instructions !== undefined) identity = { ...identity, instructions: result.data.instructions };
        this.#identity = identity;
        this.#sessionId = exchange.sessionId;
        await this.#notify('notifications/initialized');
    }

    /** Sends one request, re-initializing once when the server no longer knows this session. */
    async #request(method: string, params: CliProtocolObject): Promise<CliProtocolValue | undefined> {
        try {
            return (await this.#send(method, params)).result;
        } catch (cause) {
            if (!(cause instanceof McpSessionExpired)) throw cause;
            await this.#initialize();
            try {
                return (await this.#send(method, params)).result;
            } catch (retryCause) {
                if (retryCause instanceof McpSessionExpired) throw createResponseInvalid('The MCP server kept ending the session');
                throw retryCause;
            }
        }
    }

    async #notify(method: string): Promise<void> {
        const response = await this.#post({ jsonrpc: '2.0', method });
        await response.body?.cancel().catch(() => undefined);
        if (response.status >= 400) await this.#throwHttpFailure(response, false);
    }

    async #send(
        method: string,
        params: CliProtocolObject,
    ): Promise<{ result: CliProtocolValue | undefined; sessionId: string | undefined }> {
        const id = this.#nextRequestId;
        this.#nextRequestId += 1;
        const hadSession = this.#sessionId !== undefined;
        const response = await this.#post({ jsonrpc: '2.0', id, method, params });
        if (response.status !== 200) {
            await this.#throwHttpFailure(response, hadSession);
        }
        const sessionId = response.headers.get('mcp-session-id') ?? this.#sessionId;
        const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
        const message = contentType.includes('text/event-stream')
            ? await this.#readEventStreamResponse(response, id)
            : await this.#readJsonResponse(response, id);
        if (message.error !== undefined) throw this.#createRpcFailure(message.error);
        return { result: message.result, sessionId };
    }

    #headers(): Headers {
        const headers = new Headers({ Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' });
        headers.set('MCP-Protocol-Version', this.#identity.protocolVersion);
        if (this.#sessionId !== undefined) headers.set('Mcp-Session-Id', this.#sessionId);
        return headers;
    }

    async #post(message: CliProtocolObject): Promise<Response> {
        try {
            return await this.#options.fetch(this.#options.url, {
                method: 'POST',
                headers: this.#headers(),
                body: JSON.stringify(message),
                signal: this.#options.signal,
            });
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            if (this.#options.signal?.aborted === true) throw new McpRequestAborted();
            throw new CliExit('The Modem MCP server could not be reached', 1, {
                code: 'CLI_MCP_UNAVAILABLE',
                retryable: true,
                cause,
            });
        }
    }

    async #readJsonResponse(response: Response, id: number): Promise<z.infer<typeof rpcResponseSchema>> {
        const text = await this.#readBoundedText(response);
        const message = rpcResponseSchema.safeParse(this.#decode(text));
        if (!message.success || message.data.id !== id) throw createResponseInvalid('The MCP server returned a malformed response');
        return message.data;
    }

    /** Reads the event stream until the response to request `id` arrives, surfacing progress on the way. */
    async #readEventStreamResponse(response: Response, id: number): Promise<z.infer<typeof rpcResponseSchema>> {
        if (response.body === null) throw createResponseInvalid('The MCP server returned an empty event stream');
        const idle = createIdleDeadline(MCP_IDLE_TIMEOUT_MS);
        try {
            const events = readServerSentEvents(response.body.pipeThrough(idle.watch()), MAX_MCP_RESPONSE_BYTES);
            for await (const event of events) {
                if (event.event !== 'message') continue;
                const decoded = this.#decode(event.data);
                const answer = rpcResponseSchema.safeParse(decoded);
                if (answer.success && (answer.data.result !== undefined || answer.data.error !== undefined)) {
                    if (answer.data.id === id) return answer.data;
                    continue;
                }
                const inbound = rpcInboundRequestSchema.safeParse(decoded);
                if (!inbound.success) throw createResponseInvalid('The MCP server sent a malformed message');
                if (inbound.data.id === undefined) this.#reportNotification(inbound.data.method, inbound.data.params);
                else await this.#refuseServerRequest(inbound.data.id, inbound.data.method);
            }
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            if (cause instanceof ServerSentEventLimitError) throw createResponseInvalid('The MCP server response is too large');
            if (this.#options.signal?.aborted === true) throw new McpRequestAborted();
            throw new CliExit('The connection to the Modem MCP server was lost before it answered', 1, {
                code: 'CLI_MCP_UNAVAILABLE',
                retryable: true,
                cause,
            });
        } finally {
            idle.clear();
        }
        throw new CliExit('The Modem MCP server closed the stream before it answered', 1, { code: 'CLI_MCP_UNAVAILABLE', retryable: true });
    }

    #reportNotification(method: string, params: CliProtocolValue | undefined): void {
        const report = this.#options.onProgress;
        if (report === undefined) return;
        if (method === 'notifications/progress') {
            const progress = progressParamsSchema.safeParse(params);
            if (progress.success && progress.data.message !== undefined) report(progress.data.message);
        } else if (method === 'notifications/message') {
            const log = logParamsSchema.safeParse(params);
            const text = z.string().safeParse(log.success ? log.data.data : undefined);
            if (text.success) report(text.data);
        }
    }

    /** This client offers no sampling, elicitation or roots; `ping` is the one server request it answers. */
    async #refuseServerRequest(id: string | number, method: string): Promise<void> {
        const reply: CliProtocolObject =
            method === 'ping'
                ? { jsonrpc: '2.0', id, result: {} }
                : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not supported by this client: ${method}` } };
        try {
            const response = await this.#post(reply);
            await response.body?.cancel().catch(() => undefined);
        } catch {
            // The server asked for something optional; failing to decline it must not fail the tool call.
        }
    }

    async #readBoundedText(response: Response): Promise<string> {
        if (response.body === null) return '';
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let text = '';
        let receivedBytes = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                receivedBytes += value.byteLength;
                if (receivedBytes > MAX_MCP_RESPONSE_BYTES) throw createResponseInvalid('The MCP server response is too large');
                text += decoder.decode(value, { stream: true });
            }
        } catch (cause) {
            await reader.cancel().catch(() => undefined);
            if (cause instanceof CliExit) throw cause;
            if (this.#options.signal?.aborted === true) throw new McpRequestAborted();
            throw new CliExit('The connection to the Modem MCP server was lost before it answered', 1, {
                code: 'CLI_MCP_UNAVAILABLE',
                retryable: true,
                cause,
            });
        }
        return text + decoder.decode();
    }

    /** Decodes one JSON document and redacts every known credential value from it before anything reads it. */
    #decode(text: string): DecodedJsonValue {
        let decoded: DecodedJsonValue;
        try {
            decoded = parseDecodedJsonText(text);
        } catch {
            throw createResponseInvalid('The MCP server returned a response that is not JSON');
        }
        return redactDecodedJsonSecrets(decoded, this.#options.secrets);
    }

    /** Maps a non-200 HTTP answer onto the CLI's failure taxonomy. */
    async #throwHttpFailure(response: Response, hadSession: boolean): Promise<never> {
        const status = response.status;
        const text = await this.#readBoundedText(response).catch(() => '');
        let body: DecodedJsonValue | undefined;
        try {
            body = text === '' ? undefined : this.#decode(text);
        } catch {
            body = undefined;
        }
        // 404 for a request that carried a session id means the session is gone (Streamable HTTP, session management).
        if (status === 404 && hadSession) throw new McpSessionExpired();
        if (status === 401) {
            const authRequired = createCredentialAuthRequired('signed_out');
            throw new CliExit('The Modem MCP server did not accept this sign-in; run `modem auth login`', 2, {
                code: 'CLI_AUTH_REQUIRED',
                status,
                safeDetails: { reason: 'rejected' },
                nextStep: authRequired.nextStep,
            });
        }
        const rpcError = rpcResponseSchema.safeParse(body);
        if (rpcError.success && rpcError.data.error !== undefined) throw this.#createRpcFailure(rpcError.data.error, status);
        if (status === 429) {
            throw new CliExit('The Modem MCP server is rate limiting this caller; try again shortly', 5, {
                code: 'CLI_RATE_LIMITED',
                status,
                retryable: true,
                retryAfter: response.headers.get('retry-after') ?? undefined,
            });
        }
        if (status >= 500) {
            throw new CliExit(`The Modem MCP server is unavailable (HTTP ${status}); try again shortly`, 1, {
                code: 'CLI_MCP_UNAVAILABLE',
                status,
                retryable: true,
            });
        }
        throw new CliExit(`The Modem MCP server refused the request (HTTP ${status})`, status === 404 ? 4 : 3, {
            code: 'CLI_MCP_REQUEST_FAILED',
            status,
        });
    }

    /** Maps a JSON-RPC error object onto a CLI failure, keeping the server's code and (redacted, bounded) message. */
    #createRpcFailure(error: { code: number; message: string }, status?: number): CliExit {
        const message = redactKnownSecretText(error.message, this.#options.secrets).slice(0, MAX_ERROR_TEXT_LENGTH);
        if (error.code === MCP_UNSUPPORTED_PROTOCOL_VERSION_CODE) {
            return new CliExit('The Modem MCP server no longer accepts the protocol version this CLI speaks; upgrade the CLI', 1, {
                code: 'CLI_MCP_PROTOCOL_UNSUPPORTED',
                status,
                safeDetails: { requested_protocol_version: MCP_REQUESTED_PROTOCOL_VERSION, rpc_code: error.code, rpc_message: message },
            });
        }
        // -32602 invalid params and -32601 method not found are the caller's to fix; anything else is the server's.
        const exitCode: CliExitCode = error.code === -32602 || error.code === -32601 ? 3 : 1;
        return new CliExit(`The Modem MCP server rejected the request: ${message}`, exitCode, {
            code: 'CLI_MCP_REQUEST_FAILED',
            status,
            safeDetails: { rpc_code: error.code, rpc_message: message },
        });
    }
}

/** The request was aborted by the caller's signal; the caller turns this into its own outcome. */
export class McpRequestAborted extends Error {
    constructor() {
        super('MCP request aborted');
        this.name = 'McpRequestAborted';
    }
}

/** The server answered 404 to a request that named a session: the session must be re-established. */
class McpSessionExpired extends Error {}

function createResponseInvalid(message: string): CliExit {
    return new CliExit(message, 1, { code: 'CLI_MCP_RESPONSE_INVALID' });
}

/** Errors a stream that delivers nothing for `timeoutMs`, so a stalled connection cannot hang the CLI forever. */
function createIdleDeadline(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
    };
    return {
        clear,
        watch: () =>
            new TransformStream<Uint8Array, Uint8Array>({
                start(controller) {
                    timer = setTimeout(() => controller.error(new Error('MCP response stalled')), timeoutMs);
                },
                transform(chunk, controller) {
                    clear();
                    timer = setTimeout(() => controller.error(new Error('MCP response stalled')), timeoutMs);
                    controller.enqueue(chunk);
                },
                flush: clear,
            }),
    };
}
