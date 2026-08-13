import { z } from 'zod';
import { CliExit, mapHttpStatusToExitCode, type CliFieldIssue, type CliNextStep } from './cli-errors.ts';
import type { CliFetch, CliHttpResponse } from './http-contracts.ts';
import { decodeUtf8Prefix } from './utf8-prefix.ts';

const MAX_SAFE_ERROR_BODY_BYTES = 16_384;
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

/** Performs one manual-redirect request and classifies network failures without embedding request secrets. */
export async function sendApiRequest(fetchImplementation: CliFetch, requestUrl: URL, init: RequestInit): Promise<CliHttpResponse> {
    try {
        const response = await fetchImplementation(requestUrl, { ...init, redirect: 'manual' });
        const rawText = await response.text();
        return {
            status: response.status,
            headers: response.headers,
            rawText,
            parsedBody: parseApiResponseBody(response.headers, rawText),
        };
    } catch {
        throw new CliExit('Network request failed', 1, { code: 'CLI_NETWORK_REQUEST_FAILED' });
    }
}

/** Converts a non-success response into a safe, structured CLI exit. */
export function classifyApiResponse(response: CliHttpResponse, options: ClassifyApiResponseOptions = {}): CliHttpResponse {
    const exitCode = mapHttpStatusToExitCode(response.status);
    if (exitCode === 0) return response;

    const secrets = options.secrets ?? [];
    const safeBody = truncateUtf8(redactResponseSecrets(response.rawText, secrets), MAX_SAFE_ERROR_BODY_BYTES);
    const safeDetails = parseSafeErrorDetails(safeBody);
    const parsedError = apiErrorBodySchema.safeParse(safeDetails);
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
        safeBody,
        safeDetails,
        fieldIssues: collectServerFieldIssues(serverError?.data),
        nextSteps: [...(options.nextSteps ?? []), ...retryNextSteps, ...defaultNextSteps],
    });
}

/** Removes known authentication secrets from an untrusted error response body. */
export function redactResponseSecrets(body: string, secrets: readonly string[]): string {
    return secrets.reduce((safeBody, secret) => (secret ? safeBody.replaceAll(secret, '[REDACTED]') : safeBody), body);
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

/** Parses an already-redacted bounded JSON body for the machine-readable details field. */
function parseSafeErrorDetails(safeBody: string): unknown {
    if (!safeBody) return undefined;
    try {
        return JSON.parse(safeBody);
    } catch {
        return { body: safeBody };
    }
}

/** Marks statuses where an idempotent or idempotency-keyed retry can reasonably recover. */
function isRetryableHttpStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500;
}

/** Redacts control characters and bounds an untrusted server message before using it as a terminal error. */
function sanitizeServerErrorMessage(message: string | undefined): string | undefined {
    if (message === undefined) return undefined;
    const sanitized = message.replaceAll(/\p{Cc}/gu, ' ').trim();
    return sanitized ? truncateUtf8(sanitized, 1_024) : undefined;
}

/** Truncates untrusted response text by UTF-8 bytes instead of unboundedly flooding agent context. */
function truncateUtf8(value: string, maximumBytes: number): string {
    const bytes = Buffer.from(value);
    if (bytes.byteLength <= maximumBytes) return value;
    return `${decodeUtf8Prefix(bytes, maximumBytes)?.content ?? ''}…[truncated]`;
}
