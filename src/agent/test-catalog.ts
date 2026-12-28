import { readFileSync } from 'node:fs';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { z } from 'zod';
import { precompileAgentCommandValidators } from './command-input-validation.ts';
import {
    adoptAgentCatalog,
    deriveAgentCatalog,
    getAgentCatalogExclusions,
    getAgentCatalogProvenance,
    loadAgentCommandDefinitions,
    type DerivedAgentCatalog,
} from './openapi-command-catalog.ts';

/** The committed development spec the setup file adopts for every suite. */
export const COMMITTED_SPEC_PATH = path.resolve(import.meta.dirname, '../../openapi/openapi.json');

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

/** Serializes the committed spec after one edit, standing in for a spec the API might serve next. */
export function createCommittedSpecText(mutate?: TestSpecMutation): string {
    const document = testSpecDocumentSchema.parse(JSON.parse(readFileSync(COMMITTED_SPEC_PATH, 'utf8')));
    mutate?.(document);
    return JSON.stringify(document);
}

/**
 * Adopts an edited copy of the committed spec for the current test only.
 *
 * Validators are cached per operation id, so the edited catalog's are compiled on the way in and the
 * setup-file catalog's on the way out; otherwise a test would validate against whichever schema an
 * earlier test in the same file happened to compile.
 */
export function adoptCommittedSpecForTest(mutate: TestSpecMutation): DerivedAgentCatalog {
    const installed = {
        definitions: loadAgentCommandDefinitions(),
        exclusions: getAgentCatalogExclusions(),
    };
    const installedProvenance = getAgentCatalogProvenance();
    onTestFinished(() => {
        precompileAgentCommandValidators(installed.definitions);
        adoptAgentCatalog(installed, installedProvenance);
    });

    const derived = deriveAgentCatalog(createCommittedSpecText(mutate), 'Local');
    precompileAgentCommandValidators(derived.definitions);
    adoptAgentCatalog(derived, {
        source: 'local_file',
        artifact: COMMITTED_SPEC_PATH,
        openapi_version: derived.openapiVersion,
        api_title: derived.apiTitle,
        api_version: derived.apiVersion,
        sha256: derived.sha256,
    });
    return derived;
}
