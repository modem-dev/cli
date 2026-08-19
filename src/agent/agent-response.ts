import { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import {
    createAgentExecutionArgv,
    defineAgentJsonOwnField,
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
/** The API's real maximum `limit`, offered as the single retry when a history read came back truncated. */
const MAX_HISTORY_LIMIT = 50;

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

/** Validates a response field projection against the bundled output schema before any authenticated request is sent. */
export function assertAgentResponseFields(definition: AgentCommandDefinition, fields: readonly string[] | undefined): void {
    if (fields === undefined) return;
    const availableFields = getAgentResponseFieldNames(definition);
    const unknownFields = fields.filter((field) => !availableFields.includes(field));
    if (unknownFields.length === 0) return;
    throw new CliExit(`Unknown response field${unknownFields.length === 1 ? '' : 's'}: ${unknownFields.join(', ')}`, 3, {
        code: 'CLI_RESPONSE_FIELD_UNKNOWN',
        safeDetails: { available_fields: availableFields },
        nextSteps: [describeCommandNextStep(definition)],
    });
}

/** Returns projectable object fields, using paginated item fields rather than list envelope metadata. */
export function getAgentResponseFieldNames(definition: AgentCommandDefinition): readonly string[] {
    const outputSchemaResult = agentJsonObjectSchema.safeParse(definition.outputSchema);
    if (!outputSchemaResult.success) return [];
    if (!definition.paginated) return getSchemaPropertyNames(outputSchemaResult.data);
    const outputPropertiesResult = agentJsonObjectSchema.safeParse(outputSchemaResult.data.properties);
    const dataSchemaResult = agentJsonObjectSchema.safeParse(outputPropertiesResult.success ? outputPropertiesResult.data.data : undefined);
    return getSchemaPropertyNames(dataSchemaResult.success ? dataSchemaResult.data.items : undefined);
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

/**
 * Projects requested fields and joins dashboard URLs onto a list response.
 *
 * Both transforms read from the untouched server items — the URL is derived from `id`, which a field
 * projection is free to have dropped — so they are applied together rather than chained.
 */
export function prepareAgentResponseItems(
    definition: AgentCommandDefinition,
    items: readonly AgentJsonValue[],
    options: AgentCommandOptions,
    io: CliIo,
): readonly AgentJsonValue[] {
    const fields = options.fields;
    const projected = fields === undefined ? items : items.map((item, index) => projectRecord(definition, item, fields, `/data/${index}`));
    if (!supportsDashboardUrl(definition) || !options.includeUrl) return projected;
    const location = resolveTopicDashboardLocation(options, io);
    return projected.map((item, index) =>
        agentJsonObjectSchema.parse(addTopicDashboardUrl(items[index], item, location, `/data/${index}`)),
    );
}

/** Projects requested fields and joins the dashboard URL onto one non-list response. */
export function prepareAgentResponseObject(
    definition: AgentCommandDefinition,
    payload: AgentJsonValue,
    options: AgentCommandOptions,
    io: CliIo,
): AgentJsonValue {
    const shouldProject = definition.sideEffect === 'none' && options.fields !== undefined;
    const projected = shouldProject ? projectRecord(definition, payload, options.fields ?? [], '/') : payload;
    if (!supportsDashboardUrl(definition) || !options.includeUrl) return projected;
    return agentJsonObjectSchema.parse(addTopicDashboardUrl(payload, projected, resolveTopicDashboardLocation(options, io), '/'));
}

/** Retains requested fields in caller order and reports malformed server objects as operation failures. */
function projectRecord(
    definition: AgentCommandDefinition,
    value: AgentJsonValue,
    fields: readonly string[],
    responsePath: string,
): AgentJsonObject {
    const recordResult = agentJsonObjectSchema.safeParse(value);
    if (!recordResult.success) {
        throw new CliExit(`Response field projection expected an object for ${definition.command}`, 1, {
            code: 'CLI_FIELD_PROJECTION_RESPONSE_INVALID',
            safeDetails: { path: responsePath },
            nextSteps: [describeCommandNextStep(definition)],
        });
    }
    const projectedRecord: { [field: string]: AgentJsonValue } = {};
    for (const field of fields) {
        const fieldValue = recordResult.data[field];
        if (Object.hasOwn(recordResult.data, field) && fieldValue !== undefined) {
            defineAgentJsonOwnField(projectedRecord, field, fieldValue);
        }
    }
    return projectedRecord;
}

/** Marks bounded get-history responses as truncated and offers only the API's real maximum-limit retry. */
export function createHistoryTruncationAnnotation(
    definition: AgentCommandDefinition,
    payload: AgentJsonValue,
    input: AgentJsonObject | undefined,
    pathId: string | undefined,
    options: AgentCommandOptions,
):
    | {
          readonly truncated: true;
          readonly returned_count: number;
          readonly total_count: number;
          readonly next_steps: readonly CliNextStep[];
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

    const requestedLimitResult = z.number().safeParse(input?.limit);
    const requestedLimit = requestedLimitResult.success ? requestedLimitResult.data : 20;
    return {
        truncated: true,
        returned_count: returnedCount,
        total_count: historyResult.data.totalCount,
        next_steps:
            requestedLimit < MAX_HISTORY_LIMIT
                ? [
                      {
                          action: 'retry_history_at_max_limit',
                          argv: createAgentExecutionArgv(
                              definition,
                              pathId,
                              { ...(input ?? {}), limit: MAX_HISTORY_LIMIT },
                              { ...options, outputFile: undefined },
                              undefined,
                          ),
                      },
                  ]
                : [],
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
