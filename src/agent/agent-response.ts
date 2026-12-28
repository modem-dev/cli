import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { agentJsonObjectSchema, agentJsonValueSchema, type AgentJsonObject, type AgentJsonValue } from './agent-command-invocation.ts';
import type { AgentCommandDefinition } from './openapi-command-catalog.ts';
import { addTopicDashboardUrl, type TopicDashboardLocation } from './topic-dashboard-command.ts';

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

/**
 * What a batch response says about the rows that were requested, as `meta.batch_summary` reports it.
 *
 * `outcome` is `complete` when the response accounts for every requested row and reports none failed, `partial`
 * when it reports some failed, and `indeterminate` when it does not account for every row. `unchanged_count` and
 * `unchanged_ids` appear only for an operation that skips the IDs it did not change.
 */
type BatchMutationSummary = {
    readonly outcome: 'complete' | 'partial' | 'indeterminate';
    readonly requested_count: number;
    readonly confirmed_success_count: number;
    readonly confirmed_failure_count: number;
    readonly unresolved_count: number;
    readonly unchanged_count?: number;
    readonly unchanged_ids?: readonly string[];
    readonly failed_identifiers?: readonly FailedBatchIdentifier[];
};

/** The `error.details.batch` block of a failed batch: the summary beside what the server answered. */
type BatchFailureDetail = {
    readonly summary: BatchMutationSummary;
    readonly binding_reason?: string;
    readonly results?: readonly AgentJsonObject[];
    readonly reported?: AgentJsonObject;
};

/** How one batch mutation ended, as far as its response says. */
export type BatchMutationOutcome =
    | { readonly status: 'complete'; readonly summary: BatchMutationSummary }
    | { readonly status: 'partial' | 'indeterminate'; readonly detail: BatchFailureDetail };

/** Reports whether a command can attach production dashboard URLs to its response. */
export function supportsDashboardUrl(definition: AgentCommandDefinition): boolean {
    return DASHBOARD_URL_OPERATION_IDS.has(definition.operationId);
}

/** Adds a dashboard URL to each row of a topic list. */
export function addListDashboardUrls(items: readonly AgentJsonValue[], location: TopicDashboardLocation): readonly AgentJsonValue[] {
    return items.map((item, index) => agentJsonObjectSchema.parse(addTopicDashboardUrl(item, item, location, `/data/${index}`)));
}

/** Adds a dashboard URL to one topic. */
export function addObjectDashboardUrl(payload: AgentJsonValue, location: TopicDashboardLocation): AgentJsonValue {
    return agentJsonObjectSchema.parse(addTopicDashboardUrl(payload, payload, location, '/'));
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

/** Where a batch operation that answers with one result per row keeps its request rows, and what names one. */
interface RowResultFields {
    readonly collectionField: string;
    /** Set when rows name existing records, so repeating a record may be answered once. */
    readonly identifierField?: string;
}

/** Operations whose response declares `results`, each row with its own `success`. */
const ROW_RESULT_FIELDS = new Map<string, RowResultFields>([
    ['companies.createCompanies', { collectionField: 'companies' }],
    ['companies.bulkUpdate', { collectionField: 'companies', identifierField: 'companyId' }],
    ['people.createPeople', { collectionField: 'people' }],
    ['people.bulkUpdate', { collectionField: 'people', identifierField: 'personId' }],
]);

/** Merge operations, whose response declares only `mergedCount`, by the request field naming what is merged. */
const MERGE_SOURCE_FIELDS = new Map<string, string>([
    ['companies.merge', 'sourceCompanyIds'],
    ['people.merge', 'sourcePersonIds'],
    ['topics.merge', 'sourceTopicIds'],
]);

const rowResultsSchema = z.object({ results: z.array(z.object({ success: z.boolean() }).catchall(agentJsonValueSchema)) });
const mergeResponseSchema = z.object({ mergedCount: z.number() });
const topicBulkUpdateResponseSchema = z.object({ updatedTopicIds: z.array(z.string()) });
const identifiersSchema = z.array(z.string());

/**
 * Reads how a batch mutation ended from what its operation documents, or returns undefined when the response
 * says nothing beyond itself: the caller then reports the server's answer as it is.
 */
export function readBatchMutationOutcome(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    payload: AgentJsonValue,
): BatchMutationOutcome | undefined {
    const rowFields = ROW_RESULT_FIELDS.get(definition.operationId);
    if (rowFields !== undefined) return readRowResultOutcome(rowFields, input, payload);
    if (definition.operationId === 'topics.bulkUpdate') return readTopicBulkUpdateOutcome(input, payload);
    const sourceField = MERGE_SOURCE_FIELDS.get(definition.operationId);
    return sourceField === undefined ? undefined : readMergeOutcome(input?.[sourceField], payload);
}

/**
 * Reads per-row results. The spec names no order and echoes values the server may have normalized, so the rows'
 * own `success` decides; only a response that does not answer for every requested row is indeterminate.
 */
function readRowResultOutcome(fields: RowResultFields, input: AgentJsonObject | undefined, payload: AgentJsonValue): BatchMutationOutcome {
    const rows = z.array(agentJsonObjectSchema).safeParse(input?.[fields.collectionField]).data ?? [];
    const envelope = rowResultsSchema.safeParse(payload);
    if (!envelope.success) {
        const response = agentJsonObjectSchema.safeParse(payload).data ?? {};
        const reason = Object.hasOwn(response, 'results') ? 'result_envelope_invalid' : 'result_envelope_absent';
        return createIndeterminateOutcome(rows.length, { binding_reason: reason, reported: collectReportedCounts(response) });
    }

    const { results } = envelope.data;
    const { identifierField } = fields;
    const distinctCount = identifierField === undefined ? rows.length : new Set(rows.map((row) => row[identifierField])).size;
    if (results.length !== rows.length && results.length !== distinctCount) {
        return createIndeterminateOutcome(rows.length, { binding_reason: 'result_cardinality_mismatch', results });
    }

    const sentRows = results.length === rows.length ? rows : [];
    const failedIdentifiers = results.flatMap((result, index) =>
        result.success ? [] : [findFailedBatchIdentifier([result, sentRows[index]], index)],
    );
    const counts = {
        requested_count: results.length,
        confirmed_success_count: results.length - failedIdentifiers.length,
        confirmed_failure_count: failedIdentifiers.length,
        unresolved_count: 0,
    };
    if (failedIdentifiers.length === 0) return { status: 'complete', summary: { outcome: 'complete', ...counts } };
    return {
        status: 'partial',
        detail: { summary: { outcome: 'partial', ...counts, failed_identifiers: failedIdentifiers }, results },
    };
}

/** Nothing is confirmed, so every requested row is reported unresolved beside what the server did answer. */
function createIndeterminateOutcome(requestedCount: number, answer: Omit<BatchFailureDetail, 'summary'>): BatchMutationOutcome {
    const summary: BatchMutationSummary = {
        outcome: 'indeterminate',
        requested_count: requestedCount,
        confirmed_success_count: 0,
        confirmed_failure_count: 0,
        unresolved_count: requestedCount,
    };
    return { status: 'indeterminate', detail: { summary, ...answer } };
}

/** Copies a response's top-level numbers, or returns undefined when it has none. */
function collectReportedCounts(response: AgentJsonObject): AgentJsonObject | undefined {
    const counts = Object.entries(response).filter(([, value]) => z.number().safeParse(value).success);
    return counts.length === 0 ? undefined : Object.fromEntries(counts);
}

/** The server skips IDs that match no topic and lists the ones it changed; the rest were left unchanged. */
function readTopicBulkUpdateOutcome(input: AgentJsonObject | undefined, payload: AgentJsonValue): BatchMutationOutcome | undefined {
    const requested = identifiersSchema.safeParse(input?.topicIds);
    const response = topicBulkUpdateResponseSchema.safeParse(payload);
    if (!requested.success || !response.success) return undefined;

    // UUIDs are compared without case: the server answers in its own spelling of the ones that were sent.
    const sentIds = new Map(requested.data.map((id) => [id.toLowerCase(), id]));
    const changedIds = new Set(response.data.updatedTopicIds.map((id) => id.toLowerCase()));
    const unchangedIds = [...sentIds].filter(([id]) => !changedIds.has(id)).map(([, sentId]) => sentId);
    const summary: BatchMutationSummary = {
        outcome: 'complete',
        requested_count: sentIds.size,
        confirmed_success_count: sentIds.size - unchangedIds.length,
        confirmed_failure_count: 0,
        unresolved_count: 0,
        unchanged_count: unchangedIds.length,
    };
    return { status: 'complete', summary: unchangedIds.length === 0 ? summary : { ...summary, unchanged_ids: unchangedIds } };
}

/** A merge that counts every source is complete; the spec gives no meaning to any other count. */
function readMergeOutcome(sources: AgentJsonValue | undefined, payload: AgentJsonValue): BatchMutationOutcome | undefined {
    const requestedCount = identifiersSchema.safeParse(sources).data?.length;
    if (requestedCount === undefined || mergeResponseSchema.safeParse(payload).data?.mergedCount !== requestedCount) return undefined;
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

/** Fields that identify a record to a human, most specific first, across every batch-capable resource. */
const BATCH_IDENTIFIER_FIELDS = ['companyId', 'personId', 'domain', 'primaryEmail', 'name', 'displayName'];

/** Names a failed row by the first candidate with a stable identifier: the server's result, then the row that was sent. */
function findFailedBatchIdentifier(candidates: readonly (AgentJsonObject | undefined)[], index: number): FailedBatchIdentifier {
    for (const candidate of candidates) {
        if (candidate === undefined) continue;
        for (const field of BATCH_IDENTIFIER_FIELDS) {
            const valueResult = z.string().min(1).safeParse(candidate[field]);
            if (valueResult.success) return { index, field, value: valueResult.data };
        }
    }
    return { index };
}
