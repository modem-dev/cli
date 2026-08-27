import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import {
    agentJsonObjectSchema,
    agentJsonValueSchema,
    type AgentCommandOptions,
    type AgentJsonObject,
    type AgentJsonValue,
} from './agent-command-invocation.ts';
import type { AgentCommandDefinition } from './openapi-command-catalog.ts';
import { addTopicDashboardUrl, resolveTopicDashboardLocation } from './topic-dashboard-command.ts';

const agentJsonArraySchema = z.array(agentJsonValueSchema);
const historyResponseSchema = z
    .object({
        history: agentJsonArraySchema,
        totalCount: z.number().int().nonnegative(),
    })
    .catchall(agentJsonValueSchema);

/** The commands whose responses carry a client-side dashboard link when `--include-url` is given. */
const DASHBOARD_URL_OPERATION_IDS = new Set(['topics.list', 'topics.get']);

/** One failed row of a batch mutation, identified by whichever stable field the API or request carried. */
type FailedBatchIdentifier = {
    readonly index: number;
    readonly field?: string;
    readonly value?: string;
};

/** Whether a count-only batch response proves that every requested row succeeded. */
export type CountOnlyBatchProof =
    | { readonly status: 'complete'; readonly summary: BatchMutationSummary }
    | {
          readonly status: 'indeterminate';
          readonly reason: string;
          readonly requested_count?: number;
      };

/** Whether generated batch results are safely bound to the exact validated request rows. */
export type BatchMutationBindingValidation =
    | { readonly status: 'bound' }
    | {
          readonly status: 'indeterminate';
          readonly reason: string;
          readonly requested_count?: number;
          readonly returned_count: number;
      };

/**
 * Proof-oriented per-batch outcome summary carried by every recognized batch mutation.
 *
 * `outcome` is `complete` when every requested row is confirmed succeeded, `partial` when some rows are
 * confirmed failed, and `indeterminate` when the response cannot be bound to the request. Counts report only
 * what is proven; `failed_identifiers` appears only for failures bound to exact request rows.
 */
export type BatchMutationSummary = {
    readonly outcome: 'complete' | 'partial' | 'indeterminate';
    readonly requested_count: number;
    readonly confirmed_success_count: number;
    readonly confirmed_failure_count: number;
    readonly unresolved_count: number;
    readonly failed_identifiers?: readonly FailedBatchIdentifier[];
};

/** Reports whether a command can attach production dashboard URLs to its response. */
export function supportsDashboardUrl(definition: AgentCommandDefinition): boolean {
    return DASHBOARD_URL_OPERATION_IDS.has(definition.operationId);
}

/** Adds requested dashboard URLs to complete list response objects before shared output projection. */
export function prepareAgentResponseItems(
    definition: AgentCommandDefinition,
    items: readonly AgentJsonValue[],
    options: AgentCommandOptions,
    io: CliIo,
): readonly AgentJsonValue[] {
    if (!supportsDashboardUrl(definition) || !options.includeUrl) return items;
    const location = resolveTopicDashboardLocation(options, io);
    return items.map((item, index) => agentJsonObjectSchema.parse(addTopicDashboardUrl(item, item, location, `/data/${index}`)));
}

/** Adds a requested dashboard URL to one complete response object before shared output projection. */
export function prepareAgentResponseObject(
    definition: AgentCommandDefinition,
    payload: AgentJsonValue,
    options: AgentCommandOptions,
    io: CliIo,
): AgentJsonValue {
    if (!supportsDashboardUrl(definition) || !options.includeUrl) return payload;
    return agentJsonObjectSchema.parse(addTopicDashboardUrl(payload, payload, resolveTopicDashboardLocation(options, io), '/'));
}

/** Reports bounded get-history truncation as metadata without prescribing a successful next action. */
export function createHistoryTruncationAnnotation(
    definition: AgentCommandDefinition,
    payload: AgentJsonValue,
):
    | {
          readonly truncated: true;
          readonly returned_count: number;
          readonly total_count: number;
      }
    | undefined {
    if (!definition.operationId.endsWith('.getHistory')) return undefined;
    const historyResult = historyResponseSchema.safeParse(payload);
    if (!historyResult.success) {
        throw new CliExit(`History response is invalid for ${definition.command}`, 1, {
            code: 'CLI_HISTORY_RESPONSE_INVALID',
        });
    }
    const returnedCount = historyResult.data.history.length;
    if (returnedCount >= historyResult.data.totalCount) return undefined;

    return {
        truncated: true,
        returned_count: returnedCount,
        total_count: historyResult.data.totalCount,
    };
}

/** Builds the complete or partial summary for a bound batch, naming only rows tied to exact request rows. */
export function createBatchMutationSummary(
    definition: AgentCommandDefinition,
    results: readonly AgentJsonObject[],
    failedIndexes: readonly number[],
    input: AgentJsonObject | undefined,
): BatchMutationSummary {
    const requestedCount = getBatchInputItems(definition, input)?.length ?? results.length;
    const confirmedFailureCount = failedIndexes.length;
    const summary: BatchMutationSummary = {
        outcome: confirmedFailureCount === 0 ? 'complete' : 'partial',
        requested_count: requestedCount,
        confirmed_success_count: results.length - confirmedFailureCount,
        confirmed_failure_count: confirmedFailureCount,
        unresolved_count: 0,
    };
    if (confirmedFailureCount === 0) return summary;
    return {
        ...summary,
        failed_identifiers: failedIndexes.map((index) => findFailedBatchIdentifier(definition, results[index], input, index)),
    };
}

/** Builds the indeterminate summary: nothing is confirmed, so every requested row is reported unresolved. */
export function createIndeterminateBatchSummary(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    requestedCount: number | undefined,
    returnedCount: number | undefined,
): BatchMutationSummary {
    const requested = requestedCount ?? getBatchRequestedRowCount(definition, input) ?? returnedCount ?? 0;
    return {
        outcome: 'indeterminate',
        requested_count: requested,
        confirmed_success_count: 0,
        confirmed_failure_count: 0,
        unresolved_count: requested,
    };
}

/** Fields that identify a record to a human, most specific first, across every batch-capable resource. */
const BATCH_IDENTIFIER_FIELDS = [
    'companyId',
    'personId',
    'sourceCompanyId',
    'sourcePersonId',
    'topicId',
    'id',
    'domain',
    'primaryEmail',
    'email',
    'name',
    'displayName',
];

/** Finds a stable resource identifier from a failed result, then falls back to its index-aligned input item. */
function findFailedBatchIdentifier(
    definition: AgentCommandDefinition,
    result: AgentJsonObject | undefined,
    input: AgentJsonObject | undefined,
    index: number,
): FailedBatchIdentifier {
    const inputItemResult = agentJsonObjectSchema.safeParse(getBatchInputItems(definition, input)?.[index]);
    for (const candidate of [result, inputItemResult.success ? inputItemResult.data : undefined]) {
        if (candidate === undefined) continue;
        for (const field of BATCH_IDENTIFIER_FIELDS) {
            const valueResult = z.string().min(1).safeParse(candidate[field]);
            if (valueResult.success) return { index, field, value: valueResult.data };
        }
    }
    return { index };
}

/** Fields that bind merge results to their requested target and sources. */
interface MergeResultBindingFields {
    readonly sourceField: string;
    readonly targetField: string;
    readonly resultFields: readonly string[];
}

/** Merge operation fields used to prove that result sources match the request. */
const MERGE_RESULT_BINDING_FIELDS = new Map<string, MergeResultBindingFields>([
    [
        'companies.merge',
        {
            sourceField: 'sourceCompanyIds',
            targetField: 'targetCompanyId',
            resultFields: ['companyId', 'sourceCompanyId'],
        },
    ],
    ['people.merge', { sourceField: 'sourcePersonIds', targetField: 'targetPersonId', resultFields: ['personId', 'sourcePersonId'] }],
    ['topics.merge', { sourceField: 'sourceTopicIds', targetField: 'targetTopicId', resultFields: ['topicId', 'sourceTopicId'] }],
]);

/** Request and response fields whose documented counts can prove a result-less batch outcome. */
interface CountOnlyProofFields {
    readonly requestField: string;
    readonly countField: string;
}

/**
 * Operations whose documented success response proves outcomes with a count instead of per-row results.
 *
 * Server work for row outcomes on merges and topic bulk update is deferred, so their documented count is the
 * only proof available: it succeeds only when it equals the number of requested rows, and is otherwise
 * indeterminate. Identify is absent because its documented rows carry no success signal and no count at all.
 */
const COUNT_ONLY_PROOF_FIELDS = new Map<string, CountOnlyProofFields>([
    ['companies.merge', { requestField: 'sourceCompanyIds', countField: 'mergedCount' }],
    ['people.merge', { requestField: 'sourcePersonIds', countField: 'mergedCount' }],
    ['topics.merge', { requestField: 'sourceTopicIds', countField: 'mergedCount' }],
    ['topics.bulkUpdate', { requestField: 'topicIds', countField: 'updatedCount' }],
]);

/** Reports whether an operation proves its batch outcome with a documented count rather than row results. */
export function hasCountOnlyBatchProof(definition: AgentCommandDefinition): boolean {
    return COUNT_ONLY_PROOF_FIELDS.has(definition.operationId);
}

/**
 * Proves a result-less batch outcome from the documented count, or reports why it cannot be proven.
 *
 * A count proves completeness only when it equals the number of distinct requested rows. Nothing else is
 * inferred: a short, long, missing, or malformed count leaves every requested row unresolved.
 */
export function proveCountOnlyBatchOutcome(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    response: AgentJsonObject | undefined,
): CountOnlyBatchProof {
    const fields = COUNT_ONLY_PROOF_FIELDS.get(definition.operationId);
    if (fields === undefined) return { status: 'indeterminate', reason: 'unsupported_operation' };

    const requestedResult = z.array(z.string().min(1)).safeParse(input?.[fields.requestField]);
    if (!requestedResult.success) return { status: 'indeterminate', reason: 'count_request_identifiers_unavailable' };
    const requested = requestedResult.data;
    const requestedCount = requested.length;
    if (new Set(requested).size !== requestedCount) {
        return { status: 'indeterminate', reason: 'count_request_identifiers_invalid', requested_count: requestedCount };
    }

    const countResult = z.number().int().nonnegative().safeParse(response?.[fields.countField]);
    if (!countResult.success) return { status: 'indeterminate', reason: 'count_proof_absent', requested_count: requestedCount };
    if (countResult.data !== requestedCount) {
        return { status: 'indeterminate', reason: 'count_proof_mismatch', requested_count: requestedCount };
    }

    return {
        status: 'complete',
        summary: {
            outcome: 'complete',
            requested_count: requestedCount,
            confirmed_success_count: requestedCount,
            confirmed_failure_count: 0,
            unresolved_count: 0,
        },
    };
}

interface BatchResultBindingFields {
    readonly collectionField: string;
    readonly identifierFields: readonly string[];
}

/** Stable request/result identifiers used to prove index alignment for generated batch operations. */
const BATCH_RESULT_BINDING_FIELDS = new Map<string, BatchResultBindingFields>([
    ['companies.createCompanies', { collectionField: 'companies', identifierFields: ['domain', 'name'] }],
    ['companies.bulkUpdate', { collectionField: 'companies', identifierFields: ['companyId'] }],
    ['people.createPeople', { collectionField: 'people', identifierFields: ['displayName'] }],
    ['people.bulkUpdate', { collectionField: 'people', identifierFields: ['personId'] }],
]);

/** Reports whether an operation requires batch results, accepts optional merge results, or has no row-aligned response. */
export function getBatchMutationResultRequirement(definition: AgentCommandDefinition): 'required' | 'optional' | 'none' {
    if (BATCH_RESULT_BINDING_FIELDS.has(definition.operationId)) return 'required';
    if (MERGE_RESULT_BINDING_FIELDS.has(definition.operationId)) return 'optional';
    return 'none';
}

/** Proves response cardinality and stable identifiers against the validated request before subset recovery is allowed. */
export function validateBatchMutationResultBinding(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    results: readonly AgentJsonObject[],
): BatchMutationBindingValidation {
    const batchFields = BATCH_RESULT_BINDING_FIELDS.get(definition.operationId);
    if (batchFields !== undefined) return validateIndexedBatchResultBinding(input, results, batchFields);

    const mergeFields = MERGE_RESULT_BINDING_FIELDS.get(definition.operationId);
    if (mergeFields !== undefined) return validateMergeResultBinding(input, results, mergeFields);

    return createIndeterminateBatchBinding('unsupported_operation', undefined, results.length);
}

/** Proves that each batch result remains at the index named by its unique request identifier. */
function validateIndexedBatchResultBinding(
    input: AgentJsonObject | undefined,
    results: readonly AgentJsonObject[],
    fields: BatchResultBindingFields,
): BatchMutationBindingValidation {
    const itemsResult = z.array(agentJsonObjectSchema).safeParse(input?.[fields.collectionField]);
    if (!itemsResult.success) return createIndeterminateBatchBinding('request_collection_unavailable', undefined, results.length);
    const items = itemsResult.data;
    if (items.length !== results.length)
        return createIndeterminateBatchBinding('result_cardinality_mismatch', items.length, results.length);

    const requestIdentifierKeys = new Set<string>();
    for (const [index, item] of items.entries()) {
        const requestIdentifiers = readStableIdentifierFields(item, fields.identifierFields);
        const resultIdentifiers = readStableIdentifierFields(results[index], fields.identifierFields);
        if (requestIdentifiers === undefined || resultIdentifiers === undefined) {
            return createIndeterminateBatchBinding('stable_identifier_missing', items.length, results.length);
        }
        const requestKey = JSON.stringify(requestIdentifiers);
        if (requestIdentifierKeys.has(requestKey)) {
            return createIndeterminateBatchBinding('request_identifier_not_unique', items.length, results.length);
        }
        requestIdentifierKeys.add(requestKey);
        if (requestIdentifiers.some((identifier, identifierIndex) => resultIdentifiers[identifierIndex] !== identifier)) {
            return createIndeterminateBatchBinding('result_identifier_mismatch', items.length, results.length);
        }
    }
    return { status: 'bound' };
}

/** Proves that each merge result names the unique source at the same index and no identifier outside the request. */
function validateMergeResultBinding(
    input: AgentJsonObject | undefined,
    results: readonly AgentJsonObject[],
    fields: MergeResultBindingFields,
): BatchMutationBindingValidation {
    const sourcesResult = z.array(z.string().min(1)).safeParse(input?.[fields.sourceField]);
    const targetResult = z.string().min(1).safeParse(input?.[fields.targetField]);
    if (!sourcesResult.success || !targetResult.success) {
        return createIndeterminateBatchBinding('merge_request_identifiers_unavailable', undefined, results.length);
    }
    const sources = sourcesResult.data;
    if (sources.length !== results.length)
        return createIndeterminateBatchBinding('result_cardinality_mismatch', sources.length, results.length);
    const sourceSet = new Set(sources);
    if (sourceSet.size !== sources.length || sourceSet.has(targetResult.data)) {
        return createIndeterminateBatchBinding('merge_request_identifiers_invalid', sources.length, results.length);
    }

    for (const [index, result] of results.entries()) {
        const returnedSourceIds: string[] = [];
        for (const field of fields.resultFields) {
            if (!Object.hasOwn(result, field)) continue;
            const sourceIdResult = z.string().min(1).safeParse(result[field]);
            if (!sourceIdResult.success) {
                return createIndeterminateBatchBinding('merge_result_identifier_invalid', sources.length, results.length);
            }
            returnedSourceIds.push(sourceIdResult.data);
        }
        if (
            returnedSourceIds.length === 0 ||
            returnedSourceIds.some((sourceId) => !sourceSet.has(sourceId) || sourceId !== sources[index])
        ) {
            return createIndeterminateBatchBinding('merge_result_identifier_mismatch', sources.length, results.length);
        }
    }
    return { status: 'bound' };
}

/** Reads every required stable string identifier in declaration order. */
function readStableIdentifierFields(record: AgentJsonObject | undefined, fields: readonly string[]): readonly string[] | undefined {
    if (record === undefined) return undefined;
    const identifiers: string[] = [];
    for (const field of fields) {
        if (!Object.hasOwn(record, field)) return undefined;
        const identifierResult = z.string().min(1).safeParse(record[field]);
        if (!identifierResult.success) return undefined;
        identifiers.push(identifierResult.data);
    }
    return identifiers;
}

/** Builds the stable non-executable classification for a response that cannot be tied to request rows. */
function createIndeterminateBatchBinding(
    reason: string,
    requestedCount: number | undefined,
    returnedCount: number,
): BatchMutationBindingValidation {
    if (requestedCount === undefined) return { status: 'indeterminate', reason, returned_count: returnedCount };
    return { status: 'indeterminate', reason, requested_count: requestedCount, returned_count: returnedCount };
}

/** Counts the requested rows for any recognized batch, merge, or count-only operation, so indeterminate summaries are complete. */
function getBatchRequestedRowCount(definition: AgentCommandDefinition, input: AgentJsonObject | undefined): number | undefined {
    const items = getBatchInputItems(definition, input);
    if (items !== undefined) return items.length;
    const requestField =
        COUNT_ONLY_PROOF_FIELDS.get(definition.operationId)?.requestField ??
        MERGE_RESULT_BINDING_FIELDS.get(definition.operationId)?.sourceField;
    if (requestField === undefined || input === undefined) return undefined;
    const requestedResult = z.array(agentJsonValueSchema).safeParse(input[requestField]);
    return requestedResult.success ? requestedResult.data.length : undefined;
}

/** Returns the index-aligned batch input rows for operations that expose independent per-item results. */
function getBatchInputItems(definition: AgentCommandDefinition, input: AgentJsonObject | undefined): readonly AgentJsonValue[] | undefined {
    const collectionField = getBatchInputCollectionField(definition);
    if (collectionField === undefined || input === undefined) return undefined;
    const itemsResult = agentJsonArraySchema.safeParse(input[collectionField]);
    return itemsResult.success ? itemsResult.data : undefined;
}

/** Maps batch-result operations onto the request array used to validate row binding. */
function getBatchInputCollectionField(definition: AgentCommandDefinition): string | undefined {
    return BATCH_RESULT_BINDING_FIELDS.get(definition.operationId)?.collectionField;
}
