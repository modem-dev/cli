import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import {
    CliExit,
    createRejectedCredentialRecovery,
    mapHttpStatusToExitCode,
    type CliFieldIssue,
    type CliNextStep,
} from '../core/cli-errors.ts';
import {
    isJsonDeeperThan,
    MAX_JSON_DEPTH,
    parseDecodedJsonText,
    redactDecodedJsonSecrets,
    redactKnownSecretText,
    redactSecretBytes,
    sanitizeResponseContentType,
    summarizeOpaqueBody,
    type DecodedJsonObject,
    type DecodedJsonValue,
    type OpaqueBodySummary,
} from '../safety/secret-redaction.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { decodeUtf8Prefix } from '../safety/utf8-prefix.ts';
import type { CliHttpResponse, CliSessionFetch } from './http-contracts.ts';

const MAX_SAFE_ERROR_DETAILS_BYTES = 16_384;
const MAX_SAFE_ERROR_PRESENTATION_STRING_BYTES = 1_024;
const MAX_SAFE_FIELD_ISSUES = 100;
const MAX_SAFE_FIELD_ISSUE_BYTES = 16_384;
const TRUNCATED_FIELD_ISSUE: CliFieldIssue = {
    path: '/',
    message: 'Additional server validation issues were omitted',
    code: 'server_validation_truncated',
};
/** Maximum response body retained in memory for one API request. */
export const MAX_HTTP_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
/** Maximum successful response body streamed to a raw output file. */
export const MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES = 1024 * 1024 * 1024;
/** Maximum wait for response headers once a request has been sent, not counting the time to upload its body. */
const HTTP_RESPONSE_HEADER_TIMEOUT_MS = 30_000;
/**
 * Maximum wait for a session to obtain or renew the credential a request needs. The session bounds each of its own
 * steps and names the one that failed: a sign-in request takes at most 20 seconds and a wait for the credential lock
 * 28, and renewing a sign-in can take four requests and two waits. This is past their sum, for a step that hangs
 * without a deadline of its own.
 */
const HTTP_CREDENTIAL_TIMEOUT_MS = 180_000;
/**
 * Slowest upload waited for. `fetch` does not report when a body has been sent, so the wait for headers is
 * extended by the time the body takes at this rate: about four minutes for the largest one.
 */
const MINIMUM_UPLOAD_BYTES_PER_SECOND = 64 * 1024;
/** Maximum idle wait between response body chunks. */
const HTTP_RESPONSE_BODY_IDLE_TIMEOUT_MS = 30_000;
/** Absolute deadline for consuming one response body after its headers arrive. */
const HTTP_RESPONSE_BODY_TOTAL_TIMEOUT_MS = 5 * 60_000;
/** The API's error envelope. Each field stands alone: one of an unexpected type is absent, and the rest are still read. */
const apiErrorBodySchema = z.object({
    code: z.string().optional().catch(undefined),
    message: z.string().optional().catch(undefined),
    data: z
        .object({
            fieldErrors: z.record(z.string(), z.array(z.string()).catch([])).optional().catch(undefined),
            formErrors: z.array(z.string()).optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
});

interface SafeApiErrorEnvelope {
    readonly code?: string;
    readonly message?: string;
    readonly fieldIssues: readonly CliFieldIssue[];
}

interface SafeErrorBodyOmission extends OpaqueBodySummary {
    readonly omission_reason: 'safe_error_body_limit';
}

type SafeErrorObject = DecodedJsonObject | OpaqueBodySummary | SafeErrorBodyOmission;
type SafeErrorDetails = DecodedJsonValue | SafeErrorObject | undefined;

/** A 401's safe details: the credential reason beside whatever safe facts the response body yielded. */
interface RejectedAuthDetails {
    readonly reason: 'rejected';
    /** Where the refused credential came from, when that is not the stored sign-in. */
    readonly source?: 'environment';
    readonly [name: string]: DecodedJsonValue | undefined;
}

interface ClassifiedApiExitDetails {
    code: string;
    status: number;
    retryAfter?: string;
    requestId?: string;
    retryable?: boolean;
    idempotencyKey?: string;
    safeDetails?: SafeErrorDetails | RejectedAuthDetails;
    fieldIssues?: readonly CliFieldIssue[];
    nextStep?: CliNextStep;
}

// The transport's shapes live in `http-contracts.ts` so the dependency-injection seam and the output
// layer can depend on them without dragging in this module. Re-exported here so callers that also
// use `sendApiRequest` / `classifyApiResponse` import everything from one place.
export type { CliHttpResponse } from './http-contracts.ts';

export interface ClassifyApiResponseOptions {
    readonly secrets?: readonly string[];
    /** The kind of credential the request carried, which decides how to recover when it is refused. */
    readonly credentialKind?: 'api_key' | 'person';
    readonly idempotencyKey?: string;
    /** Disables retryability itself when repeating an ambiguous mutation could duplicate a side effect. */
    readonly allowRetry?: boolean;
}

export interface SendApiRequestOptions {
    /** Streams successful response chunks to a staged sink instead of retaining them in memory. */
    readonly successfulBodyWriter?: (chunk: Uint8Array) => Promise<void>;
    /** Bounds successful response bytes written to a streaming sink without raising the buffered failure limit. */
    readonly maximumSuccessfulBodyBytes?: number;
    readonly maximumBodyBytes?: number;
    readonly headerTimeoutMs?: number;
    readonly bodyIdleTimeoutMs?: number;
    readonly bodyTotalTimeoutMs?: number;
    /** Marks transport failures safe to retry because the caller knows the request is read-only. */
    readonly retryableTransportFailure?: boolean;
}

/** Parses response bodies only when the declared media type is JSON; a truly empty body is absent, not `null`. */
export function parseApiResponseBody(headers: Headers, rawText: string): DecodedJsonValue | undefined {
    if (rawText === '') return undefined;
    const mediaType = headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json' && !mediaType?.endsWith('+json')) return undefined;
    try {
        return parseDecodedJsonText(rawText);
    } catch {
        return undefined;
    }
}

/** Performs one manual-redirect request with bounded sign-in, upload, header and body waits and secret-safe failures. */
export async function sendApiRequest(
    fetchImplementation: CliSessionFetch,
    requestUrl: URL,
    init: RequestInit,
    options: SendApiRequestOptions = {},
): Promise<CliHttpResponse> {
    const maximumBodyBytes = options.maximumBodyBytes ?? MAX_HTTP_RESPONSE_BODY_BYTES;
    const headerTimeoutMs = options.headerTimeoutMs ?? HTTP_RESPONSE_HEADER_TIMEOUT_MS;
    const bodyIdleTimeoutMs = options.bodyIdleTimeoutMs ?? HTTP_RESPONSE_BODY_IDLE_TIMEOUT_MS;
    const bodyTotalTimeoutMs = options.bodyTotalTimeoutMs ?? HTTP_RESPONSE_BODY_TOTAL_TIMEOUT_MS;
    const controller = new AbortController();
    const sourceSignal = init.signal;
    const abortFromSource = () => controller.abort(sourceSignal?.reason);
    if (sourceSignal?.aborted) abortFromSource();
    else sourceSignal?.addEventListener('abort', abortFromSource, { once: true });

    let response: Response;
    try {
        response = await fetchResponseHeaders(
            fetchImplementation,
            requestUrl,
            { ...init, redirect: 'manual', signal: controller.signal },
            controller,
            headerTimeoutMs + measureUploadAllowanceMs(init.body),
            options.retryableTransportFailure ?? false,
        );
    } catch (cause) {
        sourceSignal?.removeEventListener('abort', abortFromSource);
        if (cause instanceof CliExit) throw cause;
        throw new CliExit('Network request failed', 1, {
            code: 'CLI_NETWORK_REQUEST_FAILED',
            retryable: options.retryableTransportFailure ?? false,
            cause,
        });
    }

    try {
        if (options.successfulBodyWriter !== undefined && mapHttpStatusToExitCode(response.status) === 0) {
            const maximumSuccessfulBodyBytes = options.maximumSuccessfulBodyBytes ?? maximumBodyBytes;
            await consumeResponseBody(
                response,
                maximumSuccessfulBodyBytes,
                bodyIdleTimeoutMs,
                bodyTotalTimeoutMs,
                controller,
                options.retryableTransportFailure ?? false,
                options.successfulBodyWriter,
            );
            return { status: response.status, headers: response.headers, rawText: '', parsedBody: undefined };
        }
        const chunks: Uint8Array[] = [];
        await consumeResponseBody(
            response,
            maximumBodyBytes,
            bodyIdleTimeoutMs,
            bodyTotalTimeoutMs,
            controller,
            options.retryableTransportFailure ?? false,
            async (chunk) => {
                chunks.push(chunk);
            },
        );
        const rawBytes = Buffer.concat(chunks);
        const rawText = rawBytes.toString('utf8');
        return {
            status: response.status,
            headers: response.headers,
            rawBytes,
            rawText,
            parsedBody: parseApiResponseBody(response.headers, rawText),
        };
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw new CliExit('Network response body could not be read', 1, {
            code: 'CLI_NETWORK_RESPONSE_READ_FAILED',
            retryable: options.retryableTransportFailure ?? false,
            cause,
        });
    } finally {
        sourceSignal?.removeEventListener('abort', abortFromSource);
    }
}

/** Converts a non-success response into a safe, structured CLI exit. */
export function classifyApiResponse(response: CliHttpResponse, options: ClassifyApiResponseOptions = {}): CliHttpResponse {
    const exitCode = mapHttpStatusToExitCode(response.status);
    const secrets = options.secrets ?? [];
    if (exitCode === 0) {
        return { ...redactApiResponseBody(response, secrets), headers: sanitizeResponseHeaders(response.headers, secrets) };
    }

    const { parsedBody } = response;
    const safeDetails = createSafeErrorDetails(response, secrets);
    const serverError = createSafeServerError(parsedBody, secrets);
    const retryable = options.allowRetry !== false && isRetryableHttpStatus(response.status);
    const retryAfter = sanitizeResponseMetadata(response.headers.get('retry-after'), secrets);
    const requestId = sanitizeResponseMetadata(response.headers.get('request-id') ?? response.headers.get('x-request-id'), secrets);

    // A normal-command server 401 is the single public rejected-credential state. `modem api`
    // prints the response body itself and takes only the exit code from this failure.
    const rejectedCredential = response.status === 401 ? createRejectedCredentialRecovery(options.credentialKind ?? 'person') : undefined;
    const exitDetails: ClassifiedApiExitDetails = {
        code: rejectedCredential !== undefined ? 'CLI_AUTH_REQUIRED' : (serverError?.code ?? `HTTP_${response.status}`),
        status: response.status,
        retryAfter,
        requestId,
        fieldIssues: serverError?.fieldIssues,
        nextStep: rejectedCredential?.nextStep,
    };
    if (retryable) exitDetails.retryable = true;
    if (retryable && options.idempotencyKey !== undefined) exitDetails.idempotencyKey = options.idempotencyKey;
    if (rejectedCredential !== undefined) {
        const source = options.credentialKind === 'api_key' ? 'environment' : undefined;
        exitDetails.safeDetails = createRejectedAuthDetails(safeDetails, source);
    } else if (safeDetails !== undefined) exitDetails.safeDetails = safeDetails;

    const message = rejectedCredential?.message ?? serverError?.message ?? `API request failed with status ${response.status}`;
    throw new CliExit(message, exitCode, exitDetails);
}

/** Replaces the secrets that occur in a response's body, returning `response` itself when none does. */
export function redactApiResponseBody(response: CliHttpResponse, secrets: readonly string[]): CliHttpResponse {
    const rawBytes = response.rawBytes ?? Buffer.from(response.rawText);
    const redactedBytes = redactSecretBytes(rawBytes, secrets);
    const parsedBody = response.parsedBody === undefined ? undefined : redactDecodedJsonSecrets(response.parsedBody, secrets);
    if (redactedBytes === rawBytes && parsedBody === response.parsedBody) return response;
    // A secret in decoded JSON may be spelled there with any escapes, so that body is serialized again without it.
    const safeBytes = parsedBody === response.parsedBody ? redactedBytes : Buffer.from(JSON.stringify(parsedBody));
    return { ...response, rawBytes: safeBytes, rawText: Buffer.from(safeBytes).toString('utf8'), parsedBody };
}

/** Redacts and bounds the response headers that can reach output, dropping what is unusable. */
export function sanitizeResponseHeaders(headers: Headers, secrets: readonly string[]): Headers {
    const safeHeaders = new Headers(headers);
    for (const name of ['request-id', 'x-request-id', 'retry-after']) {
        const safeValue = sanitizeResponseMetadata(headers.get(name), secrets);
        if (safeValue === undefined) safeHeaders.delete(name);
        else safeHeaders.set(name, safeValue);
    }
    const safeContentType = sanitizeResponseContentType(headers, secrets);
    if (safeContentType === undefined) safeHeaders.delete('content-type');
    else safeHeaders.set('content-type', safeContentType);
    return safeHeaders;
}

/** Parses the typed API error envelope from the original body and redacts every retained string. */
function createSafeServerError(decodedBody: DecodedJsonValue | undefined, secrets: readonly string[]): SafeApiErrorEnvelope | undefined {
    const parsedError = apiErrorBodySchema.safeParse(decodedBody);
    if (!parsedError.success) return undefined;

    const { code, message, data } = parsedError.data;
    const safeError: SafeApiErrorEnvelope = {
        code: code === undefined ? undefined : sanitizeServerErrorMessage(code, secrets),
        message: message === undefined ? undefined : sanitizeServerErrorMessage(message, secrets),
        fieldIssues: collectServerFieldIssues(data, secrets),
    };
    return safeError;
}

/** Keeps a JSON error whole without its secrets; an opaque, oversized or absurdly nested one is only summarized. */
function createSafeErrorDetails(response: CliHttpResponse, secrets: readonly string[]): SafeErrorDetails {
    const { parsedBody } = response;
    if (parsedBody === undefined && response.rawText === '') return undefined;
    const summary = summarizeOpaqueBody(response.headers, response.rawBytes ?? response.rawText, secrets);
    if (parsedBody === undefined) return summary;
    if (!isJsonDeeperThan(parsedBody, MAX_JSON_DEPTH)) {
        const safeBody = redactDecodedJsonSecrets(parsedBody, secrets);
        if (Buffer.byteLength(JSON.stringify(safeBody)) <= MAX_SAFE_ERROR_DETAILS_BYTES) return safeBody;
    }
    return { ...summary, omission_reason: 'safe_error_body_limit' };
}

/**
 * Names the rejected-credential reason without discarding the response's own safe failure diagnostics.
 *
 * The body's facts keep the keys every other status uses, and one that is not an object is kept under `body`.
 * `reason` and `source` are written last so a server body can never redefine the CLI's own classification.
 */
function createRejectedAuthDetails(safeDetails: SafeErrorDetails, source: 'environment' | undefined): RejectedAuthDetails {
    const classification: RejectedAuthDetails = source === undefined ? { reason: 'rejected' } : { reason: 'rejected', source };
    if (safeDetails === undefined) return classification;
    if (isSafeErrorObject(safeDetails)) return { ...safeDetails, ...classification };
    return { body: safeDetails, ...classification };
}

/** Narrows failure details to a keyed object, which a credential reason can be recorded beside. */
function isSafeErrorObject(details: Exclude<SafeErrorDetails, undefined>): details is SafeErrorObject {
    return Object(details) === details && !Array.isArray(details);
}

/** Converts oRPC's flattened Zod issues into redacted, bounded path/message pairs. */
function collectServerFieldIssues(data: z.infer<typeof apiErrorBodySchema>['data'], secrets: readonly string[]): readonly CliFieldIssue[] {
    if (data === undefined) return [];
    const retainedIssues: CliFieldIssue[] = [];
    let retainedBytes = 0;
    let wasTruncated = false;

    const retainIssue = (issue: CliFieldIssue): boolean => {
        const issueBytes = approximateFieldIssueBytes(issue);
        if (
            retainedIssues.length >= MAX_SAFE_FIELD_ISSUES - 1 ||
            retainedBytes + issueBytes + approximateFieldIssueBytes(TRUNCATED_FIELD_ISSUE) > MAX_SAFE_FIELD_ISSUE_BYTES
        ) {
            wasTruncated = true;
            return false;
        }
        retainedIssues.push(issue);
        retainedBytes += issueBytes;
        return true;
    };

    const fieldErrors = data.fieldErrors ?? {};
    fieldIssueLoop: for (const field in fieldErrors) {
        if (!Object.hasOwn(fieldErrors, field)) continue;
        const messages = fieldErrors[field];
        if (messages === undefined) continue;
        for (const message of messages) {
            const retained = retainIssue({
                path: `/${sanitizeServerErrorText(field, secrets)}`,
                message: sanitizeServerErrorText(message, secrets),
                code: 'server_validation',
            });
            if (!retained) break fieldIssueLoop;
        }
    }

    if (!wasTruncated) {
        for (const message of data.formErrors ?? []) {
            const retained = retainIssue({
                path: '/',
                message: sanitizeServerErrorText(message, secrets),
                code: 'server_validation',
            });
            if (!retained) break;
        }
    }

    if (wasTruncated) retainedIssues.push(TRUNCATED_FIELD_ISSUE);
    return retainedIssues;
}

/** Estimates one issue's retained UTF-8 footprint without serializing the complete untrusted collection. */
function approximateFieldIssueBytes(issue: CliFieldIssue): number {
    return Buffer.byteLength(issue.path) + Buffer.byteLength(issue.message) + Buffer.byteLength(issue.code ?? '');
}

/** Marks statuses where an idempotent or idempotency-keyed retry can reasonably recover. */
function isRetryableHttpStatus(status: number): boolean {
    // 501 Not Implemented is a permanent capability gap, never a transient failure, so it is never retried.
    if (status === 501) return false;
    return status === 408 || status === 429 || status >= 500;
}

/** Makes an untrusted server message terminal-inert and bounds it before presentation. */
function sanitizeServerErrorMessage(message: string, secrets: readonly string[]): string | undefined {
    const sanitized = sanitizeServerErrorText(message, secrets).trim();
    return sanitized || undefined;
}

/** Redacts, terminal-sanitizes, and byte-bounds one typed server error string. */
function sanitizeServerErrorText(value: string, secrets: readonly string[]): string {
    return truncateUtf8(renderTerminalSafeText(redactKnownSecretText(value, secrets)), MAX_SAFE_ERROR_PRESENTATION_STRING_BYTES);
}

/** Redacts and bounds one untrusted response metadata header before it reaches a CLI failure. */
function sanitizeResponseMetadata(value: string | null, secrets: readonly string[]): string | undefined {
    if (value === null) return undefined;
    const sanitized = sanitizeServerErrorText(value, secrets).trim();
    return sanitized || undefined;
}

/** Truncates untrusted response text by UTF-8 bytes instead of unboundedly flooding agent context. */
function truncateUtf8(value: string, maximumBytes: number): string {
    const bytes = Buffer.from(value);
    if (bytes.byteLength <= maximumBytes) return value;
    // ASCII, because response metadata is stored back into `Headers`, which accept nothing past U+00FF.
    const suffix = '...[truncated]';
    const maximumPrefixBytes = Math.max(0, maximumBytes - Buffer.byteLength(suffix));
    return `${decodeUtf8Prefix(bytes, maximumPrefixBytes)?.content ?? ''}${suffix}`;
}

/** The extra time a request body may take to upload; only text and byte bodies are large enough to need any. */
function measureUploadAllowanceMs(body: RequestInit['body']): number {
    const text = z.string().safeParse(body);
    const byteCount = text.success ? Buffer.byteLength(text.data) : body instanceof Uint8Array ? body.byteLength : 0;
    return Math.floor(byteCount / MINIMUM_UPLOAD_BYTES_PER_SECOND) * 1_000;
}

/**
 * Sends one request and waits for its response headers, aborting it when the deadline of the current phase
 * expires. The session reports when it starts obtaining a credential and when it sends the request, and each
 * phase starts its own deadline.
 */
async function fetchResponseHeaders(
    fetchImplementation: CliSessionFetch,
    requestUrl: URL,
    init: RequestInit,
    controller: AbortController,
    headerTimeoutMs: number,
    retryable: boolean,
): Promise<Response> {
    let timeout: NodeJS.Timeout | undefined;
    let isSettled = false;
    let rejectDeadline: (cause: CliExit) => void = () => undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        rejectDeadline = reject;
    });
    const startPhase = (isAuthenticating: boolean): void => {
        clearTimeout(timeout);
        // A session that outlives its deadline goes on reporting; nothing waits for it any more.
        if (isSettled) return;
        timeout = setTimeout(
            () => {
                controller.abort();
                rejectDeadline(isAuthenticating ? createCredentialTimeoutExit() : createHeaderTimeoutExit(headerTimeoutMs, retryable));
            },
            isAuthenticating ? HTTP_CREDENTIAL_TIMEOUT_MS : headerTimeoutMs,
        );
        timeout.unref?.();
    };
    startPhase(false);
    try {
        return await Promise.race([fetchImplementation(requestUrl, init, startPhase), deadline]);
    } finally {
        isSettled = true;
        clearTimeout(timeout);
    }
}

/** Creates the failure for a request whose response headers never arrived. */
function createHeaderTimeoutExit(timeoutMs: number, retryable: boolean): CliExit {
    return new CliExit(`API response headers exceeded the ${timeoutMs}ms timeout`, 1, {
        code: 'CLI_HTTP_HEADER_TIMEOUT',
        retryable,
        safeDetails: { timeout_ms: timeoutMs },
    });
}

/** Creates the failure for a credential that could not be obtained in time. The server applied nothing, so any request can be repeated. */
function createCredentialTimeoutExit(): CliExit {
    return new CliExit(
        `The stored sign-in could not be exchanged for an access token within ${HTTP_CREDENTIAL_TIMEOUT_MS}ms; nothing was changed`,
        1,
        {
            code: 'CLI_CREDENTIAL_TIMEOUT',
            retryable: true,
            safeDetails: { timeout_ms: HTTP_CREDENTIAL_TIMEOUT_MS },
        },
    );
}

/** Hands a response body to `writeChunk` piece by piece, cancelling it on a byte overflow, a deadline or a failed write. */
async function consumeResponseBody(
    response: Response,
    maximumBodyBytes: number,
    idleTimeoutMs: number,
    totalTimeoutMs: number,
    controller: AbortController,
    retryable: boolean,
    writeChunk: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
    if (response.body === null) return;
    const reader = response.body.getReader();
    const totalDeadline = performance.now() + totalTimeoutMs;
    let byteCount = 0;
    try {
        while (true) {
            const result = await readResponseChunk(reader, idleTimeoutMs, totalDeadline, totalTimeoutMs, controller, retryable);
            if (result.done) break;
            byteCount += result.value.byteLength;
            if (byteCount > maximumBodyBytes) throw createHttpResponseTooLargeExit(maximumBodyBytes);
            await writeChunk(result.value);
        }
    } catch (cause) {
        await reader.cancel(cause).catch(() => undefined);
        throw cause;
    } finally {
        reader.releaseLock();
    }
}

/** Creates the stable response-too-large failure shared by in-memory and streamed body reads. */
function createHttpResponseTooLargeExit(maximumBodyBytes: number): CliExit {
    return new CliExit(`API response body exceeded the ${maximumBodyBytes}-byte limit`, 1, {
        code: 'CLI_HTTP_RESPONSE_TOO_LARGE',
        safeDetails: { maximum_body_bytes: maximumBodyBytes },
    });
}

/** Applies the idle deadline to one stream read so a slow body cannot occupy the CLI forever. */
async function readResponseChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    idleTimeoutMs: number,
    totalDeadline: number,
    totalTimeoutMs: number,
    controller: AbortController,
    retryable: boolean,
): Promise<ReadableStreamReadResult<Uint8Array>> {
    const remainingTotalMs = Math.max(0, totalDeadline - performance.now());
    const timeoutMs = Math.min(idleTimeoutMs, remainingTotalMs);
    const isTotalDeadline = remainingTotalMs <= idleTimeoutMs;
    let timeout: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            reader.read(),
            new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(() => {
                    const timeoutError = isTotalDeadline
                        ? new CliExit(`API response body exceeded the ${totalTimeoutMs}ms total deadline`, 1, {
                              code: 'CLI_HTTP_BODY_TOTAL_TIMEOUT',
                              retryable,
                              safeDetails: { timeout_ms: totalTimeoutMs },
                          })
                        : new CliExit(`API response body was idle for ${idleTimeoutMs}ms`, 1, {
                              code: 'CLI_HTTP_BODY_TIMEOUT',
                              retryable,
                              safeDetails: { timeout_ms: idleTimeoutMs },
                          });
                    reject(timeoutError);
                    if (isTotalDeadline) controller.abort(timeoutError);
                }, timeoutMs);
                timeout.unref?.();
            }),
        ]);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}
