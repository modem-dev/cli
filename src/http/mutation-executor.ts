import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliFetch, CliHttpResponse, CliSessionFetch } from './http-contracts.ts';
import { classifyApiResponse, sendApiRequest } from './http-transport.ts';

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
}

/** Sends and classifies a mutation, reporting its idempotency key when its outcome is unknown or it can be retried. */
export async function executeIdempotentMutation(request: IdempotentMutationRequest): Promise<CliHttpResponse> {
    const response = await sendIdempotentMutation(request);
    return classifyApiResponse(response, { secrets: request.secrets, idempotencyKey: request.idempotencyKey });
}

/**
 * Sends a mutation without classifying its HTTP status.
 *
 * A keyed mutation that was sent and got no complete response fails as `request_outcome: "unknown"` with its
 * key. A failure to authenticate it, before it is sent or after a 401 refused it, passes through unchanged.
 */
export async function sendIdempotentMutation(request: IdempotentMutationRequest): Promise<CliHttpResponse> {
    const { idempotencyKey } = request;
    let isAuthenticating = false;
    const fetchMutation: CliFetch = (input, init) =>
        request.fetchImplementation(input, init, (authenticating) => {
            isAuthenticating = authenticating;
        });
    try {
        return await sendApiRequest(fetchMutation, request.url, request.init, { retryableTransportFailure: idempotencyKey !== undefined });
    } catch (cause) {
        if (!(cause instanceof CliExit) || isAuthenticating || idempotencyKey === undefined) throw cause;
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
    response: CliHttpResponse,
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
        outputExternalizationOutcome: cause.outputExternalizationOutcome,
        cause,
    });
}

/** Adds outcome fields only when an existing safe-details value is a JSON object. */
function mergeSafeDetails(existingDetails: CliExit['safeDetails'], fields: MutationOutcomeFields) {
    const existingResult = jsonObjectSchema.safeParse(existingDetails);
    const existingFields = existingResult.success ? existingResult.data : {};
    return { ...existingFields, ...fields };
}
