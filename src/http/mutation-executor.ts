import { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliFetch, CliHttpResponse } from './http-contracts.ts';
import { classifyApiResponse, sendApiRequest } from './http-transport.ts';

const jsonObjectSchema = z.record(z.string(), z.unknown());

interface MutationResponseClassificationOptions {
    readonly secrets: readonly string[];
    readonly nextSteps?: readonly CliNextStep[];
    readonly retryNextStep?: CliNextStep;
    readonly idempotencyKey?: string;
}

interface MutationOutcomeFields {
    readonly request_outcome: 'applied' | 'unknown';
    readonly request_status?: number;
    readonly idempotency_key?: string;
}

/** Input for one idempotency-keyed mutation whose unknown outcome must remain replayable. */
export interface IdempotentMutationRequest {
    readonly fetchImplementation: CliFetch;
    readonly url: URL;
    readonly init: RequestInit;
    readonly secrets: readonly string[];
    readonly idempotencyKey?: string;
    readonly retryStep?: CliNextStep;
    readonly failureNextSteps?: readonly CliNextStep[];
}

/** Sends and classifies a mutation while preserving the same replay key after ambiguous transport failure. */
export async function executeIdempotentMutation(request: IdempotentMutationRequest): Promise<CliHttpResponse> {
    const response = await sendIdempotentMutation(request);
    let classificationOptions: MutationResponseClassificationOptions = {
        secrets: request.secrets,
        nextSteps: request.failureNextSteps,
    };
    if (request.retryStep !== undefined) {
        classificationOptions = { ...classificationOptions, retryNextStep: request.retryStep };
    }
    if (request.idempotencyKey !== undefined) {
        classificationOptions = { ...classificationOptions, idempotencyKey: request.idempotencyKey };
    }
    return classifyApiResponse(response, classificationOptions);
}

/** Sends an idempotent mutation while preserving replay guidance for transport failures, without classifying HTTP status. */
export async function sendIdempotentMutation(request: IdempotentMutationRequest): Promise<CliHttpResponse> {
    let response: CliHttpResponse;
    try {
        response = await sendApiRequest(request.fetchImplementation, request.url, request.init);
    } catch (cause) {
        if (!(cause instanceof CliExit) || request.idempotencyKey === undefined || request.retryStep === undefined) throw cause;
        throw new CliExit(cause.message, cause.exitCode, {
            code: cause.code,
            retryable: true,
            idempotencyKey: request.idempotencyKey,
            safeDetails: mergeSafeDetails(cause.safeDetails, {
                request_outcome: 'unknown',
                idempotency_key: request.idempotencyKey,
            }),
            nextSteps: [request.retryStep, ...cause.nextSteps],
            cause,
        });
    }

    return response;
}

/** Reclassifies a post-send output failure without losing an already-applied mutation or its replay key. */
export function createAppliedMutationOutputFailure<Cause>(
    cause: Cause,
    response: CliHttpResponse,
    idempotencyKey: string | undefined,
    replayStep: CliNextStep | undefined,
): Cause | CliExit {
    if (!(cause instanceof CliExit) || cause.outputAlreadyWritten) return cause;
    const replaySteps = replayStep === undefined ? [] : [replayStep];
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
        idempotencyKey,
        safeDetails: mergeSafeDetails(cause.safeDetails, outcomeFields),
        nextSteps: [...replaySteps, ...cause.nextSteps],
        cause,
    });
}

/** Adds outcome fields only when an existing safe-details value is a JSON object. */
function mergeSafeDetails(existingDetails: CliExit['safeDetails'], fields: MutationOutcomeFields) {
    const existingResult = jsonObjectSchema.safeParse(existingDetails);
    const existingFields = existingResult.success ? existingResult.data : {};
    return { ...existingFields, ...fields };
}
