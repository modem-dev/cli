import { agentJsonObjectSchema } from './agent-command-invocation.ts';
import { collectAgentOperationSemanticIssues } from './command-input-validation.ts';

describe('mutations that would do nothing, or something other than what was meant', () => {
    it.each([
        ['an update of nothing', 'topics.update', {}, ['empty_update']],
        ['an update of an empty nested object', 'people.update', { customFields: {} }, ['empty_update']],
        ['clearing a field, which is a change', 'topics.update', { ownerId: null }, []],
        ['emptying a list, which is a change', 'topics.update', { tags: [] }, []],
        [
            'a person row naming only itself',
            'people.bulkUpdate',
            { people: [{ personId: 'p1', name: 'A' }, { personId: 'p2' }] },
            ['empty_bulk_item'],
        ],
        ['a company row that is not an object', 'companies.bulkUpdate', { companies: ['c1'] }, ['empty_bulk_item']],
        ['a topic bulk update with only ids', 'topics.bulkUpdate', { topicIds: ['t1'] }, ['empty_bulk_update']],
        ['a reason to archive without archiving', 'topics.update', { archivedReason: 'done' }, ['archived_reason_requires_archive']],
        [
            'a reason to archive while unarchiving',
            'topics.update',
            { archivedReason: 'x', archived: false },
            ['archived_reason_requires_archive'],
        ],
        ['identifying no one', 'identities.identify', { identifications: [{ overwrite: [] }] }, ['empty_identification']],
        [
            'identifying with empty blocks',
            'identities.identify',
            { identifications: [{ person: { emails: [], traits: {} } }] },
            ['empty_identification'],
        ],
        ['identifying by a nested value', 'identities.identify', { identifications: [{ company: { traits: { plan: 'pro' } } }] }, []],
        ['a merge source named twice', 'people.merge', { sourcePersonIds: ['a', 'a'], targetPersonId: 'b' }, ['duplicate_merge_source']],
        ['a merge without readable sources', 'people.merge', { sourcePersonIds: 'a' }, []],
    ])('%s (%s)', (_name, operationId, input, codes) => {
        const issues = collectAgentOperationSemanticIssues(operationId, agentJsonObjectSchema.parse(input));

        expect(issues.map((issue) => issue.code)).toEqual(codes);
    });

    it('refuses merging a record into itself', () => {
        const issues = collectAgentOperationSemanticIssues('topics.merge', { sourceTopicIds: ['a', 'b'], targetTopicId: 'b' });

        expect(issues).toHaveLength(1);
    });
});
