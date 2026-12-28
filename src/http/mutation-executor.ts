import { z } from 'zod';
import { CliExit, mapHttpStatusToExitCode } from '../core/cli-errors.ts';
import type { CliHttpResponse, CliSessionFetch } from './http-contracts.ts';
import {
    classifyApiResponse,
    sanitizeResponseHeaders,
    sendApiRequest,
    type ClassifyApiResponseOptions,
    type SendApiRequestOptions,
} from './http-transport.ts';

const jsonObjectSchema = z.record(z.string(), z.unknown());

interface MutationOutcomeFields {
    readonly request_outcome: 'applied' | 'unknown';
    readonly request_status?: number;
    readonly idempotency_key?: string;
}

/** One mutation, and the key that makes repeating it safe. */
interface IdempotentMutationRequest {
    readonly fetchImplementation: CliSessionFetch;
    readonly url: URL;
    readonly init: RequestInit;
    readonly secrets: readonly string[];
    readonly idempotencyKey?: string;
    readonly credentialKind?: ClassifyApiResponseOptions['credentialKind'];
    /** Where a successful response body goes when it is not kept in memory. */
    readonly successfulBody?: Pick<SendApiRequestOptions, 'successfulBodyWriter' | 'maximumSuccessfulBodyBytes'>;
}

/** Sends and classifies a mutation, reporting its idempotency key when its outcome is unknown or it can be retried. */
export async function executeIdempotentMutation(request: IdempotentMutationRequest): Promise<CliHttpResponse> {
    const response = await sendIdempotentMutation(request);
    return classifyApiResponse(response, {
        secrets: request.secrets,
        credentialKind: request.credentialKind,
        idempotencyKey: request.idempotencyKey,
        allowRetry: request.idempotencyKey !== undefined,
    });
}

/**
 * Sends a mutation without classifying its HTTP status.
 *
 * One that was answered with a 2xx and then lost its response body fails as `request_outcome: "applied"`. A
 * keyed one that was sent and got no complete response otherwise fails as `request_outcome: "unknown"` with
 * its key. A failure to authenticate it, before it is sent or after a 401 refused it, passes through unchanged.
 */
export async function sendIdempotentMutation(request: IdempotentMutationRequest): Promise<CliHttpResponse> {
    const { idempotencyKey } = request;
    const progress: { isAuthenticating: boolean; response?: Response } = { isAuthenticating: false };
    const fetchMutation: CliSessionFetch = async (input, init, onAuthenticating) => {
        const response = await request.fetchImplementation(input, init, (authenticating) => {
            progress.isAuthenticating = authenticating;
            onAuthenticating?.(authenticating);
        });
        progress.response = response;
        return response;
    };
    try {
        return await sendApiRequest(fetchMutation, request.url, request.init, {
            ...request.successfulBody,
            retryableTransportFailure: idempotencyKey !== undefined,
        });
    } catch (cause) {
        if (!(cause instanceof CliExit) || progress.isAuthenticating) throw cause;
        const { response } = progress;
        if (response !== undefined && mapHttpStatusToExitCode(response.status) === 0) {
            const safeResponse = { status: response.status, headers: sanitizeResponseHeaders(response.headers, request.secrets) };
            // The same key would bring back the same oversized response.
            const canRepeat = cause.code !== 'CLI_HTTP_RESPONSE_TOO_LARGE';
            throw createAppliedMutationOutputFailure(cause, safeResponse, idempotencyKey, canRepeat);
        }
        if (idempotencyKey === undefined) throw cause;
        throw new CliExit(cause.message, cause.exitCode, {
            code: cause.code,
            retryable: true,
            idempotencyKey,
            safeDetails: mergeSafeDetails(cause.safeDetails, { request_outcome: 'unknown', idempotency_key: idempotencyKey }),
            cause,
        });
    }
}

/**
 * Reclassifies a post-send output failure without losing an already-applied mutation or its idempotency key.
 *
 * `canRepeat` is false when repeating the mutation would only return the same unusable response: the key is
 * still reported, without the instruction to use it.
 */
export function createAppliedMutationOutputFailure<Cause>(
    cause: Cause,
    response: Pick<CliHttpResponse, 'status' | 'headers'>,
    idempotencyKey: string | undefined,
    canRepeat = true,
): Cause | CliExit {
    if (!(cause instanceof CliExit) || cause.outputAlreadyWritten) return cause;
    let outcomeFields: MutationOutcomeFields = {
        request_outcome: 'applied',
        request_status: response.status,
    };
    if (idempotencyKey !== undefined) {
        outcomeFields = { ...outcomeFields, idempotency_key: idempotencyKey };
    }
    return new CliExit(cause.message, cause.exitCode, {
        code: cause.code,
        status: response.status,
        requestId: response.headers.get('request-id') ?? response.headers.get('x-request-id') ?? undefined,
        retryAfter: response.headers.get('retry-after') ?? undefined,
        idempotencyKey: canRepeat ? idempotencyKey : undefined,
        safeDetails: mergeSafeDetails(cause.safeDetails, outcomeFields),
        cause,
    });
}

/** Adds outcome fields only when an existing safe-details value is a JSON object. */
function mergeSafeDetails(existingDetails: CliExit['safeDetails'], fields: MutationOutcomeFields) {
    const existingResult = jsonObjectSchema.safeParse(existingDetails);
    const existingFields = existingResult.success ? existingResult.data : {};
    return { ...existingFields, ...fields };
}
