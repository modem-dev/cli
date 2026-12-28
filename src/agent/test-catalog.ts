import { z } from 'zod';
import { BUNDLED_AGENT_CATALOG_SPEC, type AgentCatalogSpec } from './agent-catalog-spec.ts';

const testSpecDocumentSchema = z.looseObject({ paths: z.record(z.string(), z.record(z.string(), z.unknown())) });
/** The committed spec parsed just far enough for a test to add, replace, or remove operations. */
export type TestSpecDocument = z.infer<typeof testSpecDocumentSchema>;
/** One edit a test applies to a parsed copy of the committed spec. */
export type TestSpecMutation = (document: TestSpecDocument) => void;

/** Reads the parts of an operation a test extends in place, keeping everything else it carries. */
export const testSpecOperationSchema = z.looseObject({ parameters: z.array(z.unknown()).optional() });

/** A minimal well-formed operation, so a test only has to say where it lands in the command tree. */
export function createTestSpecOperation(operationId: string, summary: string) {
    return {
        operationId,
        summary,
        responses: { '200': { content: { 'application/json': { schema: { type: 'object' } } } } },
    };
}

/**
 * Builds an edited copy of the committed spec, as a `MODEM_CATALOG_FILE` override would supply it.
 *
 * Pass it as `catalogSpec` to `createModemCliCommand`, or write its `text` to the file an override names.
 */
export function createEditedCatalogSpec(mutate: TestSpecMutation): AgentCatalogSpec {
    const document = testSpecDocumentSchema.parse(JSON.parse(BUNDLED_AGENT_CATALOG_SPEC.text));
    mutate(document);
    return { source: 'local_file', text: JSON.stringify(document) };
}
