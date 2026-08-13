import { z } from 'zod';
import { createAgentExecutionArgv, describeCommandNextStep, type AgentCommandOptions } from './agent-command-invocation.ts';
import { CliExit, type CliNextStep } from './cli-errors.ts';
import type { CliIo } from './cli-io.ts';
import type { AgentCommandDefinition } from './openapi-command-catalog.ts';
import { addTopicDashboardUrl, resolveTopicDashboardLocation } from './topic-dashboard-command.ts';

const jsonObjectSchema = z.record(z.string(), z.unknown());
const unknownArraySchema = z.array(z.unknown());
const historyResponseSchema = z
    .object({
        history: z.array(z.unknown()),
        totalCount: z.number().int().nonnegative(),
    })
    .passthrough();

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
    const outputSchemaResult = jsonObjectSchema.safeParse(definition.outputSchema);
    if (!outputSchemaResult.success) return [];
    if (!definition.paginated) return getSchemaPropertyNames(outputSchemaResult.data);
    const outputPropertiesResult = jsonObjectSchema.safeParse(outputSchemaResult.data.properties);
    const dataSchemaResult = jsonObjectSchema.safeParse(outputPropertiesResult.success ? outputPropertiesResult.data.data : undefined);
    return getSchemaPropertyNames(dataSchemaResult.success ? dataSchemaResult.data.items : undefined);
}

/** Returns top-level JSON Schema property names, flattening `anyOf`/`oneOf` variants. */
export function getSchemaPropertyNames(schema: unknown): readonly string[] {
    const schemaResult = jsonObjectSchema.safeParse(schema);
    if (!schemaResult.success) return [];
    const propertiesResult = jsonObjectSchema.safeParse(schemaResult.data.properties);
    const directProperties = propertiesResult.success ? Object.keys(propertiesResult.data) : [];
    const variantsResult = unknownArraySchema.safeParse(schemaResult.data.anyOf ?? schemaResult.data.oneOf);
    const variantProperties = variantsResult.success ? variantsResult.data.flatMap(getSchemaPropertyNames) : [];
    return [...new Set([...directProperties, ...variantProperties])];
}

/**
 * Projects requested fields and joins dashboard URLs onto a list response.
 *
 * Both transforms read from the untouched server items — the URL is derived from `id`, which a field
 * projection is free to have dropped — so they are applied together rather than chained.
 */
export function shapeAgentResponseItems(
    definition: AgentCommandDefinition,
    items: readonly unknown[],
    options: AgentCommandOptions,
    io: CliIo,
): readonly unknown[] {
    const fields = options.fields;
    const projected = fields === undefined ? items : items.map((item, index) => projectRecord(definition, item, fields, `/data/${index}`));
    if (!supportsDashboardUrl(definition) || !options.includeUrl) return projected;
    const location = resolveTopicDashboardLocation(options, io);
    return projected.map((item, index) => addTopicDashboardUrl(items[index], item, location, `/data/${index}`));
}

/** Projects requested fields and joins the dashboard URL onto one non-list response. */
export function shapeAgentResponseObject(
    definition: AgentCommandDefinition,
    payload: unknown,
    options: AgentCommandOptions,
    io: CliIo,
): unknown {
    const shouldProject = definition.sideEffect === 'none' && options.fields !== undefined;
    const projected = shouldProject ? projectRecord(definition, payload, options.fields ?? [], '/') : payload;
    if (!supportsDashboardUrl(definition) || !options.includeUrl) return projected;
    return addTopicDashboardUrl(payload, projected, resolveTopicDashboardLocation(options, io), '/');
}

/** Retains requested fields in caller order and reports malformed server objects as operation failures. */
function projectRecord(
    definition: AgentCommandDefinition,
    value: unknown,
    fields: readonly string[],
    responsePath: string,
): Record<string, unknown> {
    const recordResult = jsonObjectSchema.safeParse(value);
    if (!recordResult.success) {
        throw new CliExit(`Response field projection expected an object for ${definition.command}`, 1, {
            code: 'CLI_FIELD_PROJECTION_RESPONSE_INVALID',
            safeDetails: { path: responsePath },
            nextSteps: [describeCommandNextStep(definition)],
        });
    }
    return Object.fromEntries(
        fields.filter((field) => Object.hasOwn(recordResult.data, field)).map((field) => [field, recordResult.data[field]]),
    );
}

/** Marks bounded get-history responses as truncated and offers only the API's real maximum-limit retry. */
export function createHistoryTruncationAnnotation(
    definition: AgentCommandDefinition,
    payload: unknown,
    input: Record<string, unknown> | undefined,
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

    const requestedLimit = typeof input?.limit === 'number' ? input.limit : 20;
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
    results: readonly Record<string, unknown>[],
    failedIndexes: readonly number[],
    input: Record<string, unknown> | undefined,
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
    result: Record<string, unknown> | undefined,
    input: Record<string, unknown> | undefined,
    index: number,
): FailedBatchIdentifier {
    const inputItemResult = jsonObjectSchema.safeParse(getBatchInputItems(definition, input)?.[index]);
    for (const candidate of [result, inputItemResult.success ? inputItemResult.data : undefined]) {
        if (candidate === undefined) continue;
        for (const field of BATCH_IDENTIFIER_FIELDS) {
            const value = candidate[field];
            if (typeof value === 'string' && value) return { index, field, value };
        }
    }
    return { index };
}

/** Narrows a retry request to the input rows whose index-aligned response results failed. */
export function createFailedBatchRetryInput(
    definition: AgentCommandDefinition,
    input: Record<string, unknown> | undefined,
    results: readonly Record<string, unknown>[],
    failedIndexes: readonly number[],
): Record<string, unknown> | undefined {
    const mergeRetryInput = createFailedMergeRetryInput(definition, input, results, failedIndexes);
    if (mergeRetryInput !== undefined) return mergeRetryInput;

    const collectionField = getBatchInputCollectionField(definition);
    const items = getBatchInputItems(definition, input);
    if (collectionField === undefined || items === undefined || failedIndexes.some((index) => items[index] === undefined)) {
        return undefined;
    }
    return { [collectionField]: failedIndexes.map((index) => items[index]) };
}

/** The merge operations whose failed sources can be retried, and the result fields that name a source. */
const MERGE_RETRY_FIELDS: Readonly<
    Record<string, { readonly sourceField: string; readonly targetField: string; readonly resultFields: readonly string[] }>
> = {
    'companies.merge': {
        sourceField: 'sourceCompanyIds',
        targetField: 'targetCompanyId',
        resultFields: ['companyId', 'sourceCompanyId'],
    },
    'people.merge': { sourceField: 'sourcePersonIds', targetField: 'targetPersonId', resultFields: ['personId', 'sourcePersonId'] },
};

/** Preserves the merge target while retrying only source identifiers explicitly reported as failed. */
function createFailedMergeRetryInput(
    definition: AgentCommandDefinition,
    input: Record<string, unknown> | undefined,
    results: readonly Record<string, unknown>[],
    failedIndexes: readonly number[],
): Record<string, unknown> | undefined {
    const mergeFields = MERGE_RETRY_FIELDS[definition.operationId];
    if (input === undefined || mergeFields === undefined || typeof input[mergeFields.targetField] !== 'string') return undefined;

    const failedSourceIds: string[] = [];
    for (const index of failedIndexes) {
        const result = results[index];
        const sourceId = mergeFields.resultFields
            .map((field) => result?.[field])
            .find((value): value is string => typeof value === 'string' && value.length > 0);
        if (sourceId === undefined) return undefined;
        failedSourceIds.push(sourceId);
    }
    return {
        [mergeFields.targetField]: input[mergeFields.targetField],
        [mergeFields.sourceField]: [...new Set(failedSourceIds)],
    };
}

/** Returns the index-aligned batch input rows for operations that expose independent per-item results. */
function getBatchInputItems(
    definition: AgentCommandDefinition,
    input: Record<string, unknown> | undefined,
): readonly unknown[] | undefined {
    const collectionField = getBatchInputCollectionField(definition);
    if (collectionField === undefined || input === undefined) return undefined;
    const itemsResult = unknownArraySchema.safeParse(input[collectionField]);
    return itemsResult.success ? itemsResult.data : undefined;
}

/** Maps batch-result operations onto the request array used to retry failed rows. */
function getBatchInputCollectionField(definition: AgentCommandDefinition): string | undefined {
    switch (definition.operationId) {
        case 'companies.createCompanies':
        case 'companies.bulkUpdate':
            return 'companies';
        case 'people.createPeople':
        case 'people.bulkUpdate':
            return 'people';
        default:
            return undefined;
    }
}
