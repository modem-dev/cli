import {
    assertAgentResponseJsonWithinBudget,
    agentJsonObjectSchema,
    defineAgentJsonOwnField,
    type AgentJsonValue,
} from './agent-command-invocation.ts';
import { validateBatchMutationResultBinding } from './agent-response.ts';
import { findAgentCommandDefinition } from './openapi-command-catalog.ts';

describe('generated agent response shaping', () => {
    it('defines an own __proto__ projection field without changing the result prototype', () => {
        const projected: { [field: string]: AgentJsonValue } = {};
        defineAgentJsonOwnField(projected, '__proto__', 'retained');

        expect(Object.hasOwn(projected, '__proto__')).toBe(true);
        expect(Object.getPrototypeOf(projected)).toBe(Object.prototype);
        expect(JSON.stringify(projected)).toBe('{"__proto__":"retained"}');
    });

    it('enforces the decoded response node budget without recursive traversal', () => {
        expect(() => assertAgentResponseJsonWithinBudget([1, 2, 3], 100, 3)).toThrow(
            expect.objectContaining({ code: 'CLI_RESPONSE_STRUCTURE_LIMIT' }),
        );
    });

    it('enforces the decoded response depth budget without recursive traversal', () => {
        let nestedValue: AgentJsonValue = null;
        for (let depth = 0; depth < 4; depth += 1) nestedValue = { nested: nestedValue };

        expect(() => assertAgentResponseJsonWithinBudget(nestedValue, 2, 100)).toThrow(
            expect.objectContaining({ code: 'CLI_RESPONSE_STRUCTURE_LIMIT' }),
        );
    });

    it.each([
        {
            resource: 'companies',
            input: {
                companies: [
                    { domain: 'duplicate.example', name: 'Duplicate Company' },
                    { domain: 'duplicate.example', name: 'Duplicate Company' },
                ],
            },
            results: [
                { domain: 'duplicate.example', name: 'Duplicate Company' },
                { domain: 'duplicate.example', name: 'Duplicate Company' },
            ],
        },
        {
            resource: 'people',
            input: { people: [{ displayName: 'Duplicate Person' }, { displayName: 'Duplicate Person' }] },
            results: [{ displayName: 'Duplicate Person' }, { displayName: 'Duplicate Person' }],
        },
    ])('keeps duplicate $resource create identifiers indeterminate after a response', ({ resource, input, results }) => {
        const definition = findAgentCommandDefinition(resource, 'create');
        if (definition === undefined) throw new Error(`Missing ${resource} create command definition`);

        expect(
            validateBatchMutationResultBinding(
                definition,
                agentJsonObjectSchema.parse(input),
                results.map((result) => agentJsonObjectSchema.parse(result)),
            ),
        ).toEqual({
            status: 'indeterminate',
            reason: 'request_identifier_not_unique',
            requested_count: 2,
            returned_count: 2,
        });
    });
});
