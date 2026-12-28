import { z } from 'zod';
import { CliExit, type CliExitCode } from '../core/cli-errors.ts';
import { untilAborted } from '../core/interruption.ts';
import type { CliSessionFetch } from '../http/http-contracts.ts';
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
const MCP_REQUESTED_PROTOCOL_VERSION = '2025-06-18';
/** Revisions whose `tools/list` and `tools/call` wire format this client reads correctly. */
const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26'];
/** JSON-RPC error code the MCP server library answers `initialize` with when it serves no version the client offers. */
const MCP_UNSUPPORTED_PROTOCOL_VERSION_CODE = -32022;
/** Largest response body (JSON or event stream) the client reads into memory. */
const MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Longest wait for response headers, and then between chunks; long-polling tools answer or keep-alive within it. */
const MCP_IDLE_TIMEOUT_MS = 30_000;
/** Longest one request may take from sending it to the end of its answer, however many keep-alives arrive. */
const MCP_TOTAL_TIMEOUT_MS = 5 * 60_000;
/** Longest wait for the server to acknowledge the end of the session; the command's result is already out. */
const MCP_CLOSE_TIMEOUT_MS = 2_000;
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
    readonly fetch: CliSessionFetch;
    /** What `fetch` authenticates with, to say what the server refused when it answers 401. */
    readonly credentialKind: 'api_key' | 'person';
    readonly url: URL;
    /** Live list of credential values to redact from anything the server sends back. */
    readonly secrets: readonly string[];
    readonly clientVersion: string;
    /** Receives progress and log text the server streams while a call runs. */
    readonly onProgress?: (text: string) => void;
    /** Milliseconds the caller has left; a request that would outlast them fails with {@link McpDeadlineReached}. */
    readonly remainingMs?: () => number;
}

/** Whether a request reached the server and was never answered, so whatever it asked for may have happened. */
interface McpDelivery {
    isUnanswered: boolean;
}

/** One HTTP answer whose body is read under the request's deadlines. */
interface McpAnswer {
    readonly status: number;
    readonly headers: Headers;
    readonly body: ReadableStream<Uint8Array> | null;
}

/** A connected MCP session. */
export class McpClient {
    readonly #options: McpClientOptions;
    #identity: McpServerIdentity;
    #sessionId: string | undefined;
    #nextRequestId = 1;
    /** Tools the server marks read-only, as far as {@link listTools} has read them. */
    readonly #readOnlyTools = new Set<string>();

    private constructor(options: McpClientOptions, identity: McpServerIdentity, sessionId: string | undefined) {
        this.#options = options;
        this.#identity = identity;
        this.#sessionId = sessionId;
    }

    /** Opens a session: negotiates the protocol version and acknowledges initialization. */
    static async connect(options: McpClientOptions): Promise<McpClient> {
        const client = new McpClient(options, { protocolVersion: MCP_REQUESTED_PROTOCOL_VERSION }, undefined);
        try {
            await client.#initialize();
        } catch (cause) {
            await client.close();
            throw cause;
        }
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
                if (!tool.success) continue;
                tools.push(tool.data);
                if (tool.data.annotations?.readOnlyHint === true) this.#readOnlyTools.add(tool.data.name);
            }
            cursor = result.data.nextCursor;
            if (cursor === undefined || cursor === '') return tools;
        }
        throw createResponseInvalid('The MCP server did not finish listing its tools');
    }

    /**
     * Calls one tool. A tool-level failure comes back as `isError: true`, not as a thrown error.
     *
     * When a call was sent and never answered, the tool may have run: unless `canRepeat` (by default, the server
     * marks the tool read-only) the failure says so and is not retryable.
     */
    async callTool(
        name: string,
        toolArguments: CliProtocolObject,
        canRepeat: boolean = this.#readOnlyTools.has(name),
    ): Promise<McpToolCallResult> {
        const delivery: McpDelivery = { isUnanswered: false };
        let answer: CliProtocolValue | undefined;
        try {
            answer = await this.#request('tools/call', { name, arguments: toolArguments }, delivery);
        } catch (cause) {
            if (canRepeat || !delivery.isUnanswered || !(cause instanceof CliExit)) throw cause;
            throw createUnknownOutcome(cause);
        }
        const result = toolCallResultSchema.safeParse(answer);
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
            await this.#exchange({ method: 'DELETE' }, discardBody, { isUnanswered: false }, MCP_CLOSE_TIMEOUT_MS);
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
    async #request(method: string, params: CliProtocolObject, delivery?: McpDelivery): Promise<CliProtocolValue | undefined> {
        try {
            return (await this.#send(method, params, delivery)).result;
        } catch (cause) {
            if (!(cause instanceof McpSessionExpired)) throw cause;
            await this.#initialize();
            try {
                return (await this.#send(method, params, delivery)).result;
            } catch (retryCause) {
                if (retryCause instanceof McpSessionExpired) throw createResponseInvalid('The MCP server kept ending the session');
                throw retryCause;
            }
        }
    }

    async #notify(method: string): Promise<void> {
        await this.#post({ jsonrpc: '2.0', method }, async (answer) => {
            if (answer.status >= 400) await this.#throwHttpFailure(answer, false);
            await discardBody(answer);
        });
    }

    async #send(
        method: string,
        params: CliProtocolObject,
        delivery: McpDelivery = { isUnanswered: false },
    ): Promise<{ result: CliProtocolValue | undefined; sessionId: string | undefined }> {
        const id = this.#nextRequestId;
        this.#nextRequestId += 1;
        const hadSession = this.#sessionId !== undefined;
        const read = async (answer: McpAnswer): Promise<{ result: CliProtocolValue | undefined; sessionId: string | undefined }> => {
            if (answer.status !== 200) {
                // Below 500 the server refused the request; from 500 up a gateway may be answering for one that ran.
                if (answer.status < 500) delivery.isUnanswered = false;
                await this.#throwHttpFailure(answer, hadSession);
            }
            const sessionId = answer.headers.get('mcp-session-id') ?? this.#sessionId;
            const contentType = (answer.headers.get('content-type') ?? '').toLowerCase();
            const message = contentType.includes('text/event-stream')
                ? await this.#readEventStreamResponse(answer, id)
                : await this.#readJsonResponse(answer, id);
            delivery.isUnanswered = false;
            if (message.error !== undefined) throw this.#createRpcFailure(message.error);
            return { result: message.result, sessionId };
        };
        return this.#post({ jsonrpc: '2.0', id, method, params }, read, delivery);
    }

    #headers(): Headers {
        const headers = new Headers({ Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' });
        headers.set('MCP-Protocol-Version', this.#identity.protocolVersion);
        if (this.#sessionId !== undefined) headers.set('Mcp-Session-Id', this.#sessionId);
        return headers;
    }

    #post<Result>(
        message: CliProtocolObject,
        read: (answer: McpAnswer) => Promise<Result>,
        delivery: McpDelivery = { isUnanswered: false },
    ): Promise<Result> {
        return this.#exchange({ method: 'POST', body: JSON.stringify(message) }, read, delivery);
    }

    /**
     * Sends one request and reads its answer with `read`, both under the same deadlines: headers and every chunk
     * within the idle limit, and the whole exchange within `timeoutMs`, or by default the total limit or the time
     * the caller has left. A redirect is refused, because the request carries a credential and the tool's input.
     */
    async #exchange<Result>(
        init: Pick<RequestInit, 'method' | 'body'>,
        read: (answer: McpAnswer) => Promise<Result>,
        delivery: McpDelivery,
        timeoutMs?: number,
    ): Promise<Result> {
        const remainingMs = timeoutMs === undefined ? (this.#options.remainingMs?.() ?? MCP_TOTAL_TIMEOUT_MS) : timeoutMs;
        if (remainingMs <= 0) throw new McpDeadlineReached();
        const limits =
            remainingMs < MCP_TOTAL_TIMEOUT_MS
                ? new RequestLimits(remainingMs, new McpDeadlineReached())
                : new RequestLimits(MCP_TOTAL_TIMEOUT_MS, createTimeout(MCP_TOTAL_TIMEOUT_MS));
        let hasAnswer = false;
        try {
            const response = await untilAborted(limits.signal, () => {
                delivery.isUnanswered = true;
                return this.#options.fetch(
                    this.#options.url,
                    { ...init, headers: this.#headers(), redirect: 'manual', signal: limits.signal },
                    (authenticating) => {
                        delivery.isUnanswered = !authenticating;
                        // Obtaining a credential has deadlines of its own, longer together than the idle limit.
                        if (authenticating) limits.pauseIdle();
                        else limits.restartIdle();
                    },
                );
            });
            hasAnswer = true;
            limits.restartIdle();
            if (response.status >= 300 && response.status < 400) {
                delivery.isUnanswered = false;
                await response.body?.cancel().catch(() => undefined);
                throw createRedirectRefused(response.status);
            }
            const body = response.body === null ? null : response.body.pipeThrough(limits.watch());
            return await read({ status: response.status, headers: response.headers, body });
        } catch (cause) {
            if (cause instanceof CliExit || cause instanceof McpDeadlineReached || cause instanceof McpSessionExpired) throw cause;
            const message = hasAnswer
                ? 'The connection to the Modem MCP server was lost before it answered'
                : 'The Modem MCP server could not be reached';
            throw new CliExit(message, 1, { code: 'CLI_MCP_UNAVAILABLE', retryable: true, cause });
        } finally {
            limits.clear();
        }
    }

    async #readJsonResponse(response: McpAnswer, id: number): Promise<z.infer<typeof rpcResponseSchema>> {
        const text = await this.#readBoundedText(response);
        const message = rpcResponseSchema.safeParse(this.#decode(text));
        if (!message.success || message.data.id !== id) throw createResponseInvalid('The MCP server returned a malformed response');
        return message.data;
    }

    /** Reads the event stream until the response to request `id` arrives, surfacing progress on the way. */
    async #readEventStreamResponse(response: McpAnswer, id: number): Promise<z.infer<typeof rpcResponseSchema>> {
        if (response.body === null) throw createResponseInvalid('The MCP server returned an empty event stream');
        try {
            const events = readServerSentEvents(response.body, MAX_MCP_RESPONSE_BYTES);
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
            if (cause instanceof ServerSentEventLimitError) throw createResponseInvalid('The MCP server response is too large');
            throw cause;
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
            await this.#post(reply, discardBody);
        } catch {
            // The server asked for something optional; failing to decline it must not fail the tool call.
        }
    }

    async #readBoundedText(response: McpAnswer): Promise<string> {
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
            throw cause;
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
    async #throwHttpFailure(response: McpAnswer, hadSession: boolean): Promise<never> {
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
        const rpcError = rpcResponseSchema.safeParse(body).data?.error;
        const safeDetails = rpcError === undefined ? undefined : this.#describeRpcError(rpcError);
        if (status === 401 || status === 403) {
            // The session already renewed a person's token and sent it again, so signing in once more changes nothing.
            const refused =
                this.#options.credentialKind === 'api_key'
                    ? 'The Modem MCP server refused the API key in MODEM_API_KEY; replace it, or unset it to use a stored sign-in'
                    : 'The Modem MCP server refused this sign-in, although the sign-in itself is valid; signing in again will not help';
            throw new CliExit(refused, 3, {
                code: 'CLI_MCP_CREDENTIAL_REFUSED',
                status,
                safeDetails: { ...safeDetails, reason: 'rejected' },
            });
        }
        if (status === 429) {
            throw new CliExit('The Modem MCP server is rate limiting this caller; try again shortly', 5, {
                code: 'CLI_RATE_LIMITED',
                status,
                retryable: true,
                retryAfter: response.headers.get('retry-after') ?? undefined,
                safeDetails,
            });
        }
        if (status >= 500) {
            throw new CliExit(`The Modem MCP server is unavailable (HTTP ${status}); try again shortly`, 1, {
                code: 'CLI_MCP_UNAVAILABLE',
                status,
                retryable: true,
                safeDetails,
            });
        }
        if (rpcError !== undefined) throw this.#createRpcFailure(rpcError, status);
        throw new CliExit(`The Modem MCP server refused the request (HTTP ${status})`, status === 404 ? 4 : 3, {
            code: 'CLI_MCP_REQUEST_FAILED',
            status,
        });
    }

    /** Maps a JSON-RPC error object onto a CLI failure, keeping the server's code and (redacted, bounded) message. */
    #createRpcFailure(error: { code: number; message: string }, status?: number): CliExit {
        const safeDetails = this.#describeRpcError(error);
        if (error.code === MCP_UNSUPPORTED_PROTOCOL_VERSION_CODE) {
            return new CliExit('The Modem MCP server no longer accepts the protocol version this CLI speaks; upgrade the CLI', 1, {
                code: 'CLI_MCP_PROTOCOL_UNSUPPORTED',
                status,
                safeDetails: { requested_protocol_version: MCP_REQUESTED_PROTOCOL_VERSION, ...safeDetails },
            });
        }
        // -32602 invalid params and -32601 method not found are the caller's to fix; anything else is the server's.
        const exitCode: CliExitCode = error.code === -32602 || error.code === -32601 ? 3 : 1;
        return new CliExit(`The Modem MCP server rejected the request: ${safeDetails.rpc_message}`, exitCode, {
            code: 'CLI_MCP_REQUEST_FAILED',
            status,
            safeDetails,
        });
    }

    #describeRpcError(error: { code: number; message: string }) {
        return {
            rpc_code: error.code,
            rpc_message: redactKnownSecretText(error.message, this.#options.secrets).slice(0, MAX_ERROR_TEXT_LENGTH),
        };
    }
}

/** The caller's own time ran out during a request, or before it was sent; the caller turns this into its outcome. */
export class McpDeadlineReached extends Error {
    constructor() {
        super('MCP deadline reached');
        this.name = 'McpDeadlineReached';
    }
}

/** The server answered 404 to a request that named a session: the session must be re-established. */
class McpSessionExpired extends Error {}

function createResponseInvalid(message: string): CliExit {
    return new CliExit(message, 1, { code: 'CLI_MCP_RESPONSE_INVALID' });
}

function createTimeout(timeoutMs: number): CliExit {
    return new CliExit(`The Modem MCP server did not answer within ${timeoutMs / 1_000} seconds`, 1, {
        code: 'CLI_MCP_UNAVAILABLE',
        retryable: true,
        safeDetails: { timeout_ms: timeoutMs },
    });
}

function createRedirectRefused(status: number): CliExit {
    return new CliExit(`The Modem MCP server answered with a redirect (HTTP ${status}), which this CLI does not follow`, 3, {
        code: 'CLI_MCP_REQUEST_FAILED',
        status,
    });
}

/** The same failure for a call that may have changed something: repeating it is no longer the way to recover. */
function createUnknownOutcome(failure: CliExit): CliExit {
    const details = jsonObjectSchema.safeParse(failure.safeDetails).data;
    return new CliExit(`${failure.message}; the tool may have run, so check before calling it again`, failure.exitCode, {
        code: failure.code,
        status: failure.status,
        retryable: false,
        safeDetails: { ...details, request_outcome: 'unknown' },
        cause: failure,
    });
}

async function discardBody(answer: McpAnswer): Promise<void> {
    await answer.body?.cancel().catch(() => undefined);
}

/** The deadlines of one request. When one passes, `signal` aborts with the failure to report and the body errors with it. */
class RequestLimits {
    readonly #controller = new AbortController();
    readonly #totalTimer: ReturnType<typeof setTimeout>;
    #idleTimer: ReturnType<typeof setTimeout> | undefined;
    #isCleared = false;

    constructor(totalMs: number, totalFailure: Error) {
        this.#totalTimer = setTimeout(() => this.#controller.abort(totalFailure), totalMs);
        this.restartIdle();
    }

    get signal(): AbortSignal {
        return this.#controller.signal;
    }

    restartIdle(): void {
        clearTimeout(this.#idleTimer);
        // A chunk still in the pipe when the exchange ends must not start a timer nothing clears.
        if (this.#isCleared) return;
        this.#idleTimer = setTimeout(() => this.#controller.abort(createTimeout(MCP_IDLE_TIMEOUT_MS)), MCP_IDLE_TIMEOUT_MS);
    }

    /** Leaves only the total limit running until {@link restartIdle}. */
    pauseIdle(): void {
        clearTimeout(this.#idleTimer);
    }

    /** Passes a body through, restarting the idle limit at each chunk and ending the stream when a limit passes. */
    watch(): TransformStream<Uint8Array, Uint8Array> {
        const { signal } = this;
        return new TransformStream({
            start: (controller) => {
                signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
            },
            transform: (chunk, controller) => {
                this.restartIdle();
                controller.enqueue(chunk);
            },
        });
    }

    clear(): void {
        this.#isCleared = true;
        clearTimeout(this.#totalTimer);
        clearTimeout(this.#idleTimer);
    }
}
