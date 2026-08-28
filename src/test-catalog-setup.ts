import { readFileSync } from 'node:fs';
import path from 'node:path';
import { adoptAgentCatalog, deriveAgentCatalog } from './agent/openapi-command-catalog.ts';

const COMMITTED_SPEC_PATH = path.resolve(import.meta.dirname, '../openapi/openapi.json');

// The shipped CLI resolves its catalog remotely at startup; unit tests never run that resolver, so
// without this setup every catalog-backed suite would start with no catalog at all. Suites that
// exercise catalog resolution itself call `resetAgentCatalogForTesting` and install their own.
const artifactText = readFileSync(COMMITTED_SPEC_PATH, 'utf8');
const derived = deriveAgentCatalog(artifactText, 'Local');
adoptAgentCatalog(derived.definitions, {
    source: 'local_file',
    artifact: COMMITTED_SPEC_PATH,
    openapi_version: derived.openapiVersion,
    api_title: derived.apiTitle,
    api_version: derived.apiVersion,
    sha256: derived.sha256,
});
