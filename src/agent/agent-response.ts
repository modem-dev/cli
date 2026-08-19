import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import {
    describeCommandNextStep,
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
interface FailedBatchIdentifier {
    readonly index: number;
    readonly field?: string;
    readonly value?: string;
}

/** Whether generated batch results are safely bound to the exact validated request rows. */
export type BatchMutationBindingValidation =
    | { readonly status: 'bound' }
    | {
          readonly status: 'indeterminate';
          readonly reason: string;
          readonly requested_count?: number;
          readonly returned_count: number;
      };

/** Per-item outcome summary attached to a batch mutation that returned HTTP 200 with failures inside. */
export interface BatchMutationSummary {
    readonly success_count: number;
    readonly failure_count: number;
    readonly failed_identifiers: readonly FailedBatchIdentifier[];
}

/** Reports whether a command can attach production dashboard URLs to its response. */
export function supportsDashboardUrl(definition: AgentCommandDefinition): boolean {
    return DASHBOARD_URL_OPERATION_IDS.has(definition.operationId);
}

/** Returns top-level JSON Schema property names, flattening `anyOf`/`oneOf` variants. */
export function getSchemaPropertyNames(schema: AgentCommandDefinition['inputSchema']): readonly string[] {
    const schemaResult = agentJsonObjectSchema.safeParse(schema);
    if (!schemaResult.success) return [];
    const propertiesResult = agentJsonObjectSchema.safeParse(schemaResult.data.properties);
    const directProperties = propertiesResult.success ? Object.keys(propertiesResult.data) : [];
    const variantsResult = agentJsonArraySchema.safeParse(schemaResult.data.anyOf ?? schemaResult.data.oneOf);
    const variantProperties = variantsResult.success ? variantsResult.data.flatMap(getSchemaPropertyNames) : [];
    return [...new Set([...directProperties, ...variantProperties])];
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
            nextSteps: [describeCommandNextStep(definition)],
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

/** Summarizes per-item HTTP 200 failures without dropping the original batch results. */
export function createBatchMutationSummary(
    definition: AgentCommandDefinition,
    results: readonly AgentJsonObject[],
    failedIndexes: readonly number[],
    input: AgentJsonObject | undefined,
): BatchMutationSummary {
    return {
        success_count: results.length - failedIndexes.length,
        failure_count: failedIndexes.length,
        failed_identifiers: failedIndexes.map((index) => findFailedBatchIdentifier(definition, results[index], input, index)),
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

/** Narrows a retry request to the input rows whose index-aligned response results failed. */
export function createFailedBatchRetryInput(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    results: readonly AgentJsonObject[],
    failedIndexes: readonly number[],
): AgentJsonObject | undefined {
    if (validateBatchMutationResultBinding(definition, input, results).status !== 'bound') return undefined;
    const mergeRetryInput = createFailedMergeRetryInput(definition, input, results, failedIndexes);
    if (mergeRetryInput !== undefined) return mergeRetryInput;

    const collectionField = getBatchInputCollectionField(definition);
    const items = getBatchInputItems(definition, input);
    if (collectionField === undefined || items === undefined || failedIndexes.some((index) => items[index] === undefined)) {
        return undefined;
    }
    const retryItems = failedIndexes.flatMap((index) => {
        const item = items[index];
        return item === undefined ? [] : [item];
    });
    return { [collectionField]: retryItems };
}

/** The merge operations whose failed sources can be retried, and the result fields that name a source. */
interface MergeRetryFields {
    readonly sourceField: string;
    readonly targetField: string;
    readonly resultFields: readonly string[];
}

/** Merge operation fields required to reconstruct a failed-source-only retry. */
const MERGE_RETRY_FIELDS = new Map<string, MergeRetryFields>([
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

interface BatchRetryBindingFields {
    readonly collectionField: string;
    readonly identifierFields: readonly string[];
}

/** Stable request/result identifiers used to prove index alignment for generated batch operations. */
const BATCH_RETRY_BINDING_FIELDS = new Map<string, BatchRetryBindingFields>([
    ['companies.createCompanies', { collectionField: 'companies', identifierFields: ['domain', 'name'] }],
    ['companies.bulkUpdate', { collectionField: 'companies', identifierFields: ['companyId'] }],
    ['people.createPeople', { collectionField: 'people', identifierFields: ['displayName'] }],
    ['people.bulkUpdate', { collectionField: 'people', identifierFields: ['personId'] }],
]);

/** Reports whether an operation requires batch results, accepts optional merge results, or has no row-aligned response. */
export function getBatchMutationResultRequirement(definition: AgentCommandDefinition): 'required' | 'optional' | 'none' {
    if (BATCH_RETRY_BINDING_FIELDS.has(definition.operationId)) return 'required';
    if (MERGE_RETRY_FIELDS.has(definition.operationId)) return 'optional';
    return 'none';
}

/** Proves response cardinality and stable identifiers against the validated request before subset recovery is allowed. */
export function validateBatchMutationResultBinding(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    results: readonly AgentJsonObject[],
): BatchMutationBindingValidation {
    const batchFields = BATCH_RETRY_BINDING_FIELDS.get(definition.operationId);
    if (batchFields !== undefined) return validateIndexedBatchResultBinding(input, results, batchFields);

    const mergeFields = MERGE_RETRY_FIELDS.get(definition.operationId);
    if (mergeFields !== undefined) return validateMergeResultBinding(input, results, mergeFields);

    return createIndeterminateBatchBinding('unsupported_operation', undefined, results.length);
}

/** Proves that each batch result remains at the index named by its unique request identifier. */
function validateIndexedBatchResultBinding(
    input: AgentJsonObject | undefined,
    results: readonly AgentJsonObject[],
    fields: BatchRetryBindingFields,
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
    fields: MergeRetryFields,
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

/** Preserves the merge target while retrying only source identifiers explicitly reported as failed. */
function createFailedMergeRetryInput(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    results: readonly AgentJsonObject[],
    failedIndexes: readonly number[],
): AgentJsonObject | undefined {
    const mergeFields = MERGE_RETRY_FIELDS.get(definition.operationId);
    if (input === undefined || mergeFields === undefined) return undefined;
    const targetIdResult = z.string().safeParse(input[mergeFields.targetField]);
    if (!targetIdResult.success) return undefined;

    const sourceIdsResult = z.array(z.string().min(1)).safeParse(input[mergeFields.sourceField]);
    if (!sourceIdsResult.success || sourceIdsResult.data.length !== results.length) return undefined;
    const failedSourceIds: string[] = [];
    for (const index of failedIndexes) {
        const result = results[index];
        const sourceId = mergeFields.resultFields
            .map((field) => result?.[field])
            .map((value) => z.string().min(1).safeParse(value))
            .find((result) => result.success);
        if (sourceId === undefined || sourceId.data !== sourceIdsResult.data[index]) return undefined;
        failedSourceIds.push(sourceId.data);
    }
    return {
        [mergeFields.targetField]: targetIdResult.data,
        [mergeFields.sourceField]: [...new Set(failedSourceIds)],
    };
}

/** Returns the index-aligned batch input rows for operations that expose independent per-item results. */
function getBatchInputItems(definition: AgentCommandDefinition, input: AgentJsonObject | undefined): readonly AgentJsonValue[] | undefined {
    const collectionField = getBatchInputCollectionField(definition);
    if (collectionField === undefined || input === undefined) return undefined;
    const itemsResult = agentJsonArraySchema.safeParse(input[collectionField]);
    return itemsResult.success ? itemsResult.data : undefined;
}

/** Maps batch-result operations onto the request array used to retry failed rows. */
function getBatchInputCollectionField(definition: AgentCommandDefinition): string | undefined {
    return BATCH_RETRY_BINDING_FIELDS.get(definition.operationId)?.collectionField;
}
