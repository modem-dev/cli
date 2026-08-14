import { z } from 'zod';
import { CliExit, type CliNextStep } from './cli-errors.ts';
import type { CliFetch, CliHttpResponse } from './http-contracts.ts';
import { classifyApiResponse, sendApiRequest } from './http-transport.ts';

const jsonObjectSchema = z.record(z.string(), z.unknown());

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

    return classifyApiResponse(response, {
        secrets: request.secrets,
        nextSteps: request.failureNextSteps,
        ...(request.retryStep === undefined ? {} : { retryNextStep: request.retryStep }),
        ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
    });
}

/** Reclassifies a post-send output failure without losing an already-applied mutation or its replay key. */
export function createAppliedMutationOutputFailure(
    cause: unknown,
    response: CliHttpResponse,
    idempotencyKey: string | undefined,
    replayStep: CliNextStep | undefined,
): unknown {
    if (!(cause instanceof CliExit) || cause.outputAlreadyWritten) return cause;
    const replaySteps = replayStep === undefined ? [] : [replayStep];
    return new CliExit(cause.message, cause.exitCode, {
        code: cause.code,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        safeDetails: mergeSafeDetails(cause.safeDetails, {
            request_outcome: 'applied',
            request_status: response.status,
            ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
        }),
        nextSteps: [...replaySteps, ...cause.nextSteps],
        cause,
    });
}

/** Adds outcome fields only when an existing safe-details value is a JSON object. */
function mergeSafeDetails(existingDetails: unknown, fields: Record<string, unknown>): Record<string, unknown> {
    const existingResult = jsonObjectSchema.safeParse(existingDetails);
    return { ...(existingResult.success ? existingResult.data : {}), ...fields };
}
