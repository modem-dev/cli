import { BUNDLED_AGENT_CATALOG_SPEC } from './agent-catalog-spec.ts';
import {
    assertAgentResponseJsonWithinBudget,
    agentJsonObjectSchema,
    agentJsonValueSchema,
    type AgentJsonValue,
} from './agent-command-invocation.ts';
import { createHistoryTruncationAnnotation, readBatchMutationOutcome } from './agent-response.ts';
import { deriveAgentCatalog } from './openapi-command-catalog.ts';

describe('generated agent response shaping', () => {
    it('refuses a response nested past the depth limit, and only for its depth', () => {
        let nestedValue: AgentJsonValue = null;
        for (let depth = 0; depth < 1_000; depth += 1) nestedValue = { nested: nestedValue };

        expect(() => assertAgentResponseJsonWithinBudget(nestedValue)).not.toThrow();
        expect(() => assertAgentResponseJsonWithinBudget([nestedValue])).toThrow(
            expect.objectContaining({ code: 'CLI_RESPONSE_STRUCTURE_LIMIT', safeDetails: { maximum_depth: 1_000 } }),
        );
        expect(() => assertAgentResponseJsonWithinBudget(Array.from({ length: 200_000 }, (_, index) => index))).not.toThrow();
    });
});

/** The bundled definition of one operation; a name that does not exist is a test bug. */
function operation(operationId: string) {
    const definition = deriveAgentCatalog(BUNDLED_AGENT_CATALOG_SPEC, new Set()).definitions.find(
        (item) => item.operationId === operationId,
    );
    if (definition === undefined) throw new Error(`Missing ${operationId}`);
    return definition;
}

/** Reads the outcome of one operation's response to one input. */
function readOutcome(operationId: string, input: object, payload: object | null) {
    return readBatchMutationOutcome(operation(operationId), agentJsonObjectSchema.parse(input), agentJsonValueSchema.parse(payload));
}

const counts = (requested: number, succeeded: number, failed: number, unresolved: number) => ({
    requested_count: requested,
    confirmed_success_count: succeeded,
    confirmed_failure_count: failed,
    unresolved_count: unresolved,
});

describe('a batch answered with one result per row', () => {
    const people = { people: [{ personId: '1' }, { personId: '2' }] };

    it.each([
        ['rows in another order', 'people.bulkUpdate', people, [{ personId: '2' }, { personId: '1' }]],
        [
            'a domain the server normalized',
            'companies.createCompanies',
            {
                companies: [
                    { domain: 'Acme.Example', name: 'Acme' },
                    { domain: 'b.example', name: 'B' },
                ],
            },
            [
                { domain: 'acme.example', name: 'Acme' },
                { domain: 'b.example', name: 'B' },
            ],
        ],
        [
            'two people with one name',
            'people.createPeople',
            { people: [{ displayName: 'Ada' }, { displayName: 'Ada' }] },
            [{ displayName: 'Ada' }, { displayName: 'Ada' }],
        ],
        [
            'a company updated twice',
            'companies.bulkUpdate',
            { companies: [{ companyId: '1' }, { companyId: '1' }] },
            [{ companyId: '1' }, { companyId: '1' }],
        ],
    ])('is complete for %s', (_name, operationId, input, rows) => {
        const results = rows.map((row) => ({ ...row, success: true }));

        expect(readOutcome(operationId, input, { results })).toEqual({
            status: 'complete',
            summary: { outcome: 'complete', ...counts(2, 2, 0, 0) },
        });
    });

    it('is complete when a repeated record is answered once, counting it once', () => {
        const input = { companies: [{ companyId: '1' }, { companyId: '1' }, { companyId: '2' }] };
        const results = [
            { companyId: '1', success: true },
            { companyId: '2', success: true },
        ];

        expect(readOutcome('companies.bulkUpdate', input, { results })).toMatchObject({ summary: counts(2, 2, 0, 0) });
    });

    it('names a failed row by what the server returned, then by what was sent, then by its index alone', () => {
        const input = { people: [{ displayName: 'Ada' }, { displayName: 'Grace' }, {}, { displayName: 'Lin' }] };
        const results = [
            { displayName: 'ada', success: false },
            { error: 'locked', success: false },
            { error: 'locked', success: false },
            { displayName: 'Lin', success: true },
        ];

        expect(readOutcome('people.createPeople', input, { results })).toEqual({
            status: 'partial',
            detail: {
                results,
                summary: {
                    outcome: 'partial',
                    ...counts(4, 1, 3, 0),
                    failed_identifiers: [
                        { index: 0, field: 'displayName', value: 'ada' },
                        { index: 1, field: 'displayName', value: 'Grace' },
                        { index: 2 },
                    ],
                },
            },
        });
    });

    it('is indeterminate when a row has no result, and keeps the results there are', () => {
        const results = [{ personId: '1', success: true }];

        expect(readOutcome('people.bulkUpdate', people, { results })).toEqual({
            status: 'indeterminate',
            detail: {
                summary: { outcome: 'indeterminate', ...counts(2, 0, 0, 2) },
                binding_reason: 'result_cardinality_mismatch',
                results,
            },
        });
    });

    it.each([
        ['no results', { updatedCount: 2, note: 'ok' }, 'result_envelope_absent', { updatedCount: 2 }],
        ['results that are not rows', { results: 'ok' }, 'result_envelope_invalid', undefined],
        ['no body', null, 'result_envelope_absent', undefined],
    ])('is indeterminate for %s', (_name, payload, reason, reported) => {
        expect(readOutcome('people.bulkUpdate', people, payload)).toMatchObject({
            status: 'indeterminate',
            detail: { binding_reason: reason, reported },
        });
    });
});

describe('a batch answered with a count', () => {
    it('separates the topics a bulk update changed from the ones it skipped, by distinct id', () => {
        const input = { topicIds: ['AA', 'bb', 'aa', 'cc'], priority: 'high' };

        expect(readOutcome('topics.bulkUpdate', input, { updatedCount: 2, updatedTopicIds: ['aa', 'cc'] })).toEqual({
            status: 'complete',
            summary: { outcome: 'complete', ...counts(3, 2, 0, 0), unchanged_count: 1, unchanged_ids: ['bb'] },
        });
    });

    it.each([
        ['a topic update that lists no ids', 'topics.bulkUpdate', { topicIds: ['a'] }, { updatedCount: 1 }],
        ['a merge that counts fewer sources', 'people.merge', { sourcePersonIds: ['1', '2'] }, { mergedCount: 1 }],
        ['a merge without a count', 'people.merge', { sourcePersonIds: ['1'] }, null],
        ['an operation that is not a batch', 'topics.update', {}, {}],
    ])('adds nothing to %s', (_name, operationId, input, payload) => {
        expect(readOutcome(operationId, input, payload)).toBeUndefined();
    });
});

describe('a bounded history', () => {
    const history = operation('topics.getHistory');

    it('says how much of it was returned', () => {
        expect(createHistoryTruncationAnnotation(history, { history: [{}, {}], totalCount: 5 })).toEqual({
            truncated: true,
            returned_count: 2,
            total_count: 5,
        });
        expect(createHistoryTruncationAnnotation(history, { history: [{}], totalCount: 1 })).toBeUndefined();
    });

    it('is refused when the count that would show truncation is missing', () => {
        expect(() => createHistoryTruncationAnnotation(history, { history: [] })).toThrow(
            expect.objectContaining({ code: 'CLI_HISTORY_RESPONSE_INVALID' }),
        );
    });
});
