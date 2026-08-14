import { z } from 'zod';
import { CliExit, mapHttpStatusToExitCode, type CliFieldIssue, type CliNextStep } from './cli-errors.ts';
import type { CliFetch, CliHttpResponse } from './http-contracts.ts';
import { redactDecodedJsonSecrets, summarizeOpaqueBody } from './secret-redaction.ts';
import { renderTerminalSafeText } from './terminal-safe-text.ts';
import { decodeUtf8Prefix } from './utf8-prefix.ts';

const MAX_SAFE_ERROR_BODY_BYTES = 16_384;
/** Maximum response body retained in memory for one API request. */
export const MAX_HTTP_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
/** Maximum wait for the API to return response headers. */
export const HTTP_RESPONSE_HEADER_TIMEOUT_MS = 30_000;
/** Maximum idle wait between response body chunks. */
export const HTTP_RESPONSE_BODY_IDLE_TIMEOUT_MS = 30_000;

const apiErrorBodySchema = z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    data: z
        .object({
            fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
            formErrors: z.array(z.string()).optional(),
        })
        .passthrough()
        .optional(),
});

// The transport's shapes live in `http-contracts.ts` so the dependency-injection seam and the output
// layer can depend on them without dragging in this module. Re-exported here so callers that also
// use `sendApiRequest` / `classifyApiResponse` import everything from one place.
export type { CliFetch, CliHttpResponse } from './http-contracts.ts';

interface ClassifyApiResponseOptions {
    readonly secrets?: readonly string[];
    readonly nextSteps?: readonly CliNextStep[];
    readonly retryNextStep?: CliNextStep;
    readonly idempotencyKey?: string;
}

interface SendApiRequestOptions {
    /** Streams successful response chunks to a pre-reserved sink instead of retaining them in memory. */
    readonly successfulBodyWriter?: (chunk: Uint8Array) => Promise<void>;
    readonly maximumBodyBytes?: number;
    readonly headerTimeoutMs?: number;
    readonly bodyIdleTimeoutMs?: number;
}

/** Parses response bodies only when the declared media type is JSON; a truly empty body is absent, not `null`. */
export function parseApiResponseBody(headers: Headers, rawText: string): unknown {
    if (rawText === '') return undefined;
    const mediaType = headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json' && !mediaType?.endsWith('+json')) return undefined;
    try {
        return JSON.parse(rawText);
    } catch {
        return undefined;
    }
}

/** Performs one manual-redirect request with bounded headers/body reads and secret-safe failures. */
export async function sendApiRequest(
    fetchImplementation: CliFetch,
    requestUrl: URL,
    init: RequestInit,
    options: SendApiRequestOptions = {},
): Promise<CliHttpResponse> {
    const maximumBodyBytes = options.maximumBodyBytes ?? MAX_HTTP_RESPONSE_BODY_BYTES;
    const headerTimeoutMs = options.headerTimeoutMs ?? HTTP_RESPONSE_HEADER_TIMEOUT_MS;
    const bodyIdleTimeoutMs = options.bodyIdleTimeoutMs ?? HTTP_RESPONSE_BODY_IDLE_TIMEOUT_MS;
    const controller = new AbortController();
    const sourceSignal = init.signal;
    const abortFromSource = () => controller.abort(sourceSignal?.reason);
    if (sourceSignal?.aborted) abortFromSource();
    else sourceSignal?.addEventListener('abort', abortFromSource, { once: true });

    let response: Response;
    try {
        response = await waitForResponseHeaders(
            fetchImplementation(requestUrl, { ...init, redirect: 'manual', signal: controller.signal }),
            controller,
            headerTimeoutMs,
        );
    } catch (cause) {
        sourceSignal?.removeEventListener('abort', abortFromSource);
        if (cause instanceof CliExit) throw cause;
        throw new CliExit('Network request failed', 1, { code: 'CLI_NETWORK_REQUEST_FAILED', cause });
    }

    try {
        if (options.successfulBodyWriter !== undefined && mapHttpStatusToExitCode(response.status) === 0) {
            await writeResponseBodyToSink(response, bodyIdleTimeoutMs, options.successfulBodyWriter);
            return { status: response.status, headers: response.headers, rawText: '', parsedBody: undefined };
        }
        const rawText = await readBoundedResponseText(response, maximumBodyBytes, bodyIdleTimeoutMs);
        return {
            status: response.status,
            headers: response.headers,
            rawText,
            parsedBody: parseApiResponseBody(response.headers, rawText),
        };
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw new CliExit('Network response body could not be read', 1, {
            code: 'CLI_NETWORK_RESPONSE_READ_FAILED',
            cause,
        });
    } finally {
        sourceSignal?.removeEventListener('abort', abortFromSource);
    }
}

/** Converts a non-success response into a safe, structured CLI exit. */
export function classifyApiResponse(response: CliHttpResponse, options: ClassifyApiResponseOptions = {}): CliHttpResponse {
    const exitCode = mapHttpStatusToExitCode(response.status);
    if (exitCode === 0) return response;

    const secrets = options.secrets ?? [];
    const decodedSafeDetails = createSafeErrorDetails(response, secrets);
    const serializedSafeBody = response.parsedBody === undefined ? undefined : JSON.stringify(decodedSafeDetails);
    const safeBody =
        serializedSafeBody === undefined ? undefined : truncateUtf8(serializedSafeBody, MAX_SAFE_ERROR_BODY_BYTES);
    const safeDetails =
        serializedSafeBody !== undefined && Buffer.byteLength(serializedSafeBody) > MAX_SAFE_ERROR_BODY_BYTES
            ? { ...summarizeOpaqueBody(response.headers, response.rawText), omission_reason: 'safe_error_body_limit' }
            : decodedSafeDetails;
    const parsedError = apiErrorBodySchema.safeParse(decodedSafeDetails);
    const serverError = parsedError.success ? parsedError.data : undefined;
    const retryable = isRetryableHttpStatus(response.status);
    const retryAfter = response.headers.get('retry-after') ?? undefined;
    // A 401 is nearly always a dead credential, so lead with the command that replaces one.
    const defaultNextSteps = response.status === 401 ? [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }] : [];
    const retryNextSteps =
        retryable && options.retryNextStep !== undefined
            ? [options.retryNextStep]
            : response.status === 429 && retryAfter !== undefined && /^\d+$/.test(retryAfter)
              ? [{ action: 'wait_before_retry', argv: ['sleep', retryAfter] }]
              : [];

    throw new CliExit(sanitizeServerErrorMessage(serverError?.message) ?? `API request failed with status ${response.status}`, exitCode, {
        code: serverError?.code ?? `HTTP_${response.status}`,
        status: response.status,
        retryAfter,
        requestId: response.headers.get('request-id') ?? response.headers.get('x-request-id') ?? undefined,
        ...(retryable ? { retryable: true } : {}),
        ...(retryable && options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(safeBody === undefined ? {} : { safeBody }),
        ...(safeDetails === undefined ? {} : { safeDetails }),
        fieldIssues: collectServerFieldIssues(serverError?.data),
        nextSteps: [...(options.nextSteps ?? []), ...retryNextSteps, ...defaultNextSteps],
    });
}

/** Recursively redacts a decoded JSON error; opaque and malformed bodies are represented only by digest metadata. */
function createSafeErrorDetails(response: CliHttpResponse, secrets: readonly string[]): unknown {
    if (response.parsedBody !== undefined) return redactDecodedJsonSecrets(response.parsedBody, secrets);
    if (response.rawText === '') return undefined;
    return summarizeOpaqueBody(response.headers, response.rawText);
}

/** Converts oRPC's flattened Zod issues into stable path/message pairs. */
function collectServerFieldIssues(data: z.infer<typeof apiErrorBodySchema>['data']): readonly CliFieldIssue[] {
    if (data === undefined) return [];
    const fieldIssues = Object.entries(data.fieldErrors ?? {}).flatMap(([field, messages]) =>
        messages.map((message) => ({ path: `/${field}`, message, code: 'server_validation' })),
    );
    const formIssues = (data.formErrors ?? []).map((message) => ({ path: '/', message, code: 'server_validation' }));
    return [...fieldIssues, ...formIssues];
}

/** Marks statuses where an idempotent or idempotency-keyed retry can reasonably recover. */
function isRetryableHttpStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500;
}

/** Makes an untrusted server message terminal-inert and bounds it before presentation. */
function sanitizeServerErrorMessage(message: string | undefined): string | undefined {
    if (message === undefined) return undefined;
    const sanitized = renderTerminalSafeText(message).trim();
    return sanitized ? truncateUtf8(sanitized, 1_024) : undefined;
}

/** Truncates untrusted response text by UTF-8 bytes instead of unboundedly flooding agent context. */
function truncateUtf8(value: string, maximumBytes: number): string {
    const bytes = Buffer.from(value);
    if (bytes.byteLength <= maximumBytes) return value;
    return `${decodeUtf8Prefix(bytes, maximumBytes)?.content ?? ''}…[truncated]`;
}

/** Waits for response headers and aborts the underlying request when the fixed deadline expires. */
async function waitForResponseHeaders(
    responsePromise: Promise<Response>,
    controller: AbortController,
    timeoutMs: number,
): Promise<Response> {
    let timeout: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            responsePromise,
            new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(() => {
                    controller.abort();
                    reject(
                        new CliExit(`API response headers exceeded the ${timeoutMs}ms timeout`, 1, {
                            code: 'CLI_HTTP_HEADER_TIMEOUT',
                            safeDetails: { timeout_ms: timeoutMs },
                        }),
                    );
                }, timeoutMs);
                timeout.unref?.();
            }),
        ]);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}

/** Streams a successful body to a reserved sink and cancels the reader on sink or idle failure. */
async function writeResponseBodyToSink(
    response: Response,
    idleTimeoutMs: number,
    writeChunk: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
    if (response.body === null) return;
    const reader = response.body.getReader();
    try {
        while (true) {
            const result = await readResponseChunk(reader, idleTimeoutMs);
            if (result.done) break;
            await writeChunk(result.value);
        }
    } catch (cause) {
        await reader.cancel(cause).catch(() => undefined);
        throw cause;
    } finally {
        reader.releaseLock();
    }
}

/** Reads a response incrementally, cancelling immediately on byte overflow or an idle body. */
async function readBoundedResponseText(response: Response, maximumBodyBytes: number, idleTimeoutMs: number): Promise<string> {
    if (response.body === null) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteCount = 0;
    try {
        while (true) {
            const result = await readResponseChunk(reader, idleTimeoutMs);
            if (result.done) break;
            byteCount += result.value.byteLength;
            if (byteCount > maximumBodyBytes) {
                await reader.cancel('response body byte limit exceeded');
                throw new CliExit(`API response body exceeded the ${maximumBodyBytes}-byte limit`, 1, {
                    code: 'CLI_HTTP_RESPONSE_TOO_LARGE',
                    safeDetails: { maximum_body_bytes: maximumBodyBytes },
                });
            }
            chunks.push(result.value);
        }
    } catch (cause) {
        await reader.cancel(cause).catch(() => undefined);
        throw cause;
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), byteCount).toString('utf8');
}

/** Applies the idle deadline to one stream read so a slow body cannot occupy the CLI forever. */
async function readResponseChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
    let timeout: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            reader.read(),
            new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(() => {
                    reject(
                        new CliExit(`API response body was idle for ${timeoutMs}ms`, 1, {
                            code: 'CLI_HTTP_BODY_TIMEOUT',
                            safeDetails: { timeout_ms: timeoutMs },
                        }),
                    );
                }, timeoutMs);
                timeout.unref?.();
            }),
        ]);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}
