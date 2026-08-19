import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { CliExit, mapHttpStatusToExitCode, type CliFieldIssue, type CliNextStep } from '../core/cli-errors.ts';
import {
    parseDecodedJsonText,
    redactDecodedJsonSecrets,
    redactKnownSecretText,
    sanitizeResponseContentType,
    summarizeOpaqueBody,
    type DecodedJsonValue,
    type OpaqueBodySummary,
} from '../safety/secret-redaction.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { decodeUtf8Prefix } from '../safety/utf8-prefix.ts';
import type { CliFetch, CliHttpResponse } from './http-contracts.ts';

const MAX_SAFE_ERROR_DETAILS_BYTES = 16_384;
const MAX_SAFE_ERROR_PRESENTATION_STRING_BYTES = 1_024;
const MAX_SAFE_FIELD_ISSUES = 100;
const MAX_SAFE_FIELD_ISSUE_BYTES = 16_384;
const SENSITIVE_FIELD_NAME_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;
const TRUNCATED_FIELD_ISSUE: CliFieldIssue = {
    path: '/',
    message: 'Additional server validation issues were omitted',
    code: 'server_validation_truncated',
};
/** Maximum response body retained in memory for one API request. */
export const MAX_HTTP_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
/** Maximum successful response body streamed to a raw output file. */
export const MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES = 1024 * 1024 * 1024;
/** Maximum wait for the API to return response headers. */
export const HTTP_RESPONSE_HEADER_TIMEOUT_MS = 30_000;
/** Maximum idle wait between response body chunks. */
export const HTTP_RESPONSE_BODY_IDLE_TIMEOUT_MS = 30_000;
/** Absolute deadline for consuming one response body after its headers arrive. */
export const HTTP_RESPONSE_BODY_TOTAL_TIMEOUT_MS = 5 * 60_000;
/** Largest numeric Retry-After delay emitted as executable sleep guidance. */
export const MAX_EXECUTABLE_RETRY_AFTER_SECONDS = 5 * 60;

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

interface SafeApiErrorEnvelope {
    readonly code?: string;
    readonly message?: string;
    readonly fieldIssues: readonly CliFieldIssue[];
}

interface SafeErrorBodyOmission extends OpaqueBodySummary {
    readonly omission_reason: 'safe_error_body_limit';
}

type SafeErrorDetails = DecodedJsonValue | OpaqueBodySummary | SafeErrorBodyOmission | undefined;

interface ClassifiedApiExitDetails {
    code: string;
    status: number;
    retryAfter?: string;
    requestId?: string;
    retryable?: boolean;
    idempotencyKey?: string;
    safeDetails?: SafeErrorDetails;
    fieldIssues?: readonly CliFieldIssue[];
    nextSteps: readonly CliNextStep[];
}

// The transport's shapes live in `http-contracts.ts` so the dependency-injection seam and the output
// layer can depend on them without dragging in this module. Re-exported here so callers that also
// use `sendApiRequest` / `classifyApiResponse` import everything from one place.
export type { CliFetch, CliHttpResponse } from './http-contracts.ts';

export interface ClassifyApiResponseOptions {
    readonly secrets?: readonly string[];
    readonly nextSteps?: readonly CliNextStep[];
    readonly retryNextStep?: CliNextStep;
    readonly idempotencyKey?: string;
    /** Disables executable retry guidance when replaying the request would be unsafe. */
    readonly allowRetryNextSteps?: boolean;
    /** Disables retryability itself when repeating an ambiguous mutation could duplicate a side effect. */
    readonly allowRetry?: boolean;
}

interface SendApiRequestOptions {
    /** Streams successful response chunks to a pre-reserved sink instead of retaining them in memory. */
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
    const bodyTotalTimeoutMs = options.bodyTotalTimeoutMs ?? HTTP_RESPONSE_BODY_TOTAL_TIMEOUT_MS;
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
            await writeResponseBodyToSink(
                response,
                maximumSuccessfulBodyBytes,
                bodyIdleTimeoutMs,
                bodyTotalTimeoutMs,
                controller,
                options.successfulBodyWriter,
                options.retryableTransportFailure ?? false,
            );
            return { status: response.status, headers: response.headers, rawText: '', parsedBody: undefined };
        }
        const rawBytes = await readBoundedResponseBytes(
            response,
            maximumBodyBytes,
            bodyIdleTimeoutMs,
            bodyTotalTimeoutMs,
            controller,
            options.retryableTransportFailure ?? false,
        );
        const rawText = Buffer.from(rawBytes).toString('utf8');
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
    if (exitCode === 0) return sanitizeSuccessfulApiResponse(response, secrets);

    const decodedBody = decodeClassifiedApiResponseBody(response);
    const decodedSafeDetails = createSafeErrorDetails(response, decodedBody, secrets);
    const serializedSafeDetails = decodedBody === undefined ? undefined : JSON.stringify(decodedSafeDetails);
    const safeDetails =
        serializedSafeDetails !== undefined && Buffer.byteLength(serializedSafeDetails) > MAX_SAFE_ERROR_DETAILS_BYTES
            ? {
                  ...summarizeOpaqueBody(response.headers, response.rawBytes ?? response.rawText, secrets),
                  omission_reason: 'safe_error_body_limit',
              }
            : decodedSafeDetails;
    const serverError = createSafeServerError(decodedBody, secrets);
    const retryable = options.allowRetry !== false && isRetryableHttpStatus(response.status);
    const retryAfter = sanitizeResponseMetadata(response.headers.get('retry-after'), secrets);
    const requestId = sanitizeResponseMetadata(response.headers.get('request-id') ?? response.headers.get('x-request-id'), secrets);
    // A 401 is nearly always a dead credential, so lead with the command that replaces one.
    const defaultNextSteps = response.status === 401 ? [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }] : [];
    const waitBeforeRetryStep = createWaitBeforeRetryStep(response.status, retryAfter);
    const retryNextSteps =
        options.allowRetryNextSteps === false
            ? []
            : retryable && options.retryNextStep !== undefined
              ? [options.retryNextStep]
              : waitBeforeRetryStep === undefined
                ? []
                : [waitBeforeRetryStep];

    const exitDetails: ClassifiedApiExitDetails = {
        code: serverError?.code ?? `HTTP_${response.status}`,
        status: response.status,
        retryAfter,
        requestId,
        fieldIssues: serverError?.fieldIssues,
        nextSteps: [...(options.nextSteps ?? []), ...retryNextSteps, ...defaultNextSteps],
    };
    if (retryable) exitDetails.retryable = true;
    if (retryable && options.idempotencyKey !== undefined) exitDetails.idempotencyKey = options.idempotencyKey;
    if (safeDetails !== undefined) exitDetails.safeDetails = safeDetails;

    throw new CliExit(serverError?.message ?? `API request failed with status ${response.status}`, exitCode, exitDetails);
}

/** Revalidates the raw JSON text behind a classifier response instead of trusting its unknown parsed-body seam. */
function decodeClassifiedApiResponseBody(response: CliHttpResponse): DecodedJsonValue | undefined {
    if (response.parsedBody === undefined) return undefined;
    try {
        return parseDecodedJsonText(response.rawText);
    } catch {
        return undefined;
    }
}

/** Exact-secret redacts every successful response field that can reach terminal or artifact output. */
function sanitizeSuccessfulApiResponse(response: CliHttpResponse, secrets: readonly string[]): CliHttpResponse {
    const decodedBody = decodeClassifiedApiResponseBody(response);
    const safeHeaders = new Headers(response.headers);
    for (const name of ['request-id', 'x-request-id', 'retry-after']) {
        const safeValue = sanitizeResponseMetadata(response.headers.get(name), secrets);
        if (safeValue === undefined) safeHeaders.delete(name);
        else safeHeaders.set(name, safeValue);
    }
    const safeContentType = sanitizeResponseContentType(response.headers, secrets);
    if (safeContentType === undefined) safeHeaders.delete('content-type');
    else safeHeaders.set('content-type', safeContentType);

    return {
        status: response.status,
        headers: safeHeaders,
        rawText: redactKnownSecretText(response.rawText, secrets),
        parsedBody: decodedBody === undefined ? undefined : redactDecodedJsonSecrets(decodedBody, secrets),
    };
}

/** Parses the typed API error envelope from the original body and redacts every retained string. */
function createSafeServerError(decodedBody: DecodedJsonValue | undefined, secrets: readonly string[]): SafeApiErrorEnvelope | undefined {
    const parsedError = apiErrorBodySchema.safeParse(decodedBody);
    if (!parsedError.success) return undefined;

    const { code, message, data } = parsedError.data;
    const safeError: SafeApiErrorEnvelope = {
        code: code === undefined ? undefined : sanitizeServerErrorText(code, secrets),
        message: message === undefined ? undefined : sanitizeServerErrorMessage(message, secrets),
        fieldIssues: collectServerFieldIssues(data, secrets),
    };
    return safeError;
}

/** Recursively redacts a decoded JSON error; opaque and malformed bodies are represented only by digest metadata. */
function createSafeErrorDetails(
    response: CliHttpResponse,
    decodedBody: DecodedJsonValue | undefined,
    secrets: readonly string[],
): SafeErrorDetails {
    if (decodedBody !== undefined) return redactDecodedJsonSecrets(decodedBody, secrets);
    if (response.rawText === '') return undefined;
    return summarizeOpaqueBody(response.headers, response.rawBytes ?? response.rawText, secrets);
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
        const fieldContainsCredential = SENSITIVE_FIELD_NAME_PATTERN.test(field);
        for (const message of messages) {
            const retained = retainIssue({
                path: `/${sanitizeServerErrorText(field, secrets)}`,
                message: fieldContainsCredential ? '[REDACTED]' : sanitizeServerErrorText(message, secrets),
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
    return status === 408 || status === 429 || status >= 500;
}

/** Converts a bounded numeric Retry-After into safe executable guidance while retaining larger raw metadata separately. */
function createWaitBeforeRetryStep(status: number, retryAfter: string | undefined): CliNextStep | undefined {
    if (status !== 429 || retryAfter === undefined || !/^\d+$/u.test(retryAfter)) return undefined;
    const delaySeconds = Number(retryAfter);
    if (!Number.isSafeInteger(delaySeconds) || delaySeconds > MAX_EXECUTABLE_RETRY_AFTER_SECONDS) return undefined;
    return { action: 'wait_before_retry', argv: ['sleep', String(delaySeconds)] };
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
    const suffix = '…[truncated]';
    const maximumPrefixBytes = Math.max(0, maximumBytes - Buffer.byteLength(suffix));
    return `${decodeUtf8Prefix(bytes, maximumPrefixBytes)?.content ?? ''}${suffix}`;
}

/** Waits for response headers and aborts the underlying request when the fixed deadline expires. */
async function waitForResponseHeaders(
    responsePromise: Promise<Response>,
    controller: AbortController,
    timeoutMs: number,
    retryable: boolean,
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
                            retryable,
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

/** Streams a bounded successful body to a reserved sink and cancels before an overflowing chunk is written. */
async function writeResponseBodyToSink(
    response: Response,
    maximumBodyBytes: number,
    idleTimeoutMs: number,
    totalTimeoutMs: number,
    controller: AbortController,
    writeChunk: (chunk: Uint8Array) => Promise<void>,
    retryable: boolean,
): Promise<void> {
    if (response.body === null) return;
    const reader = response.body.getReader();
    const totalDeadline = performance.now() + totalTimeoutMs;
    let byteCount = 0;
    try {
        while (true) {
            const result = await readResponseChunk(reader, idleTimeoutMs, totalDeadline, totalTimeoutMs, controller, retryable);
            if (result.done) break;
            if (result.value.byteLength > maximumBodyBytes - byteCount) {
                await reader.cancel('response body byte limit exceeded').catch(() => undefined);
                throw createHttpResponseTooLargeExit(maximumBodyBytes);
            }
            await writeChunk(result.value);
            byteCount += result.value.byteLength;
        }
    } catch (cause) {
        await reader.cancel(cause).catch(() => undefined);
        throw cause;
    } finally {
        reader.releaseLock();
    }
}

/** Reads raw response bytes incrementally, cancelling immediately on byte overflow or an idle body. */
async function readBoundedResponseBytes(
    response: Response,
    maximumBodyBytes: number,
    idleTimeoutMs: number,
    totalTimeoutMs: number,
    controller: AbortController,
    retryable: boolean,
): Promise<Uint8Array> {
    if (response.body === null) return new Uint8Array();
    const reader = response.body.getReader();
    const totalDeadline = performance.now() + totalTimeoutMs;
    const chunks: Uint8Array[] = [];
    let byteCount = 0;
    try {
        while (true) {
            const result = await readResponseChunk(reader, idleTimeoutMs, totalDeadline, totalTimeoutMs, controller, retryable);
            if (result.done) break;
            byteCount += result.value.byteLength;
            if (byteCount > maximumBodyBytes) {
                await reader.cancel('response body byte limit exceeded').catch(() => undefined);
                throw createHttpResponseTooLargeExit(maximumBodyBytes);
            }
            chunks.push(result.value);
        }
    } catch (cause) {
        await reader.cancel(cause).catch(() => undefined);
        throw cause;
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(
        chunks.map((chunk) => Buffer.from(chunk)),
        byteCount,
    );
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
