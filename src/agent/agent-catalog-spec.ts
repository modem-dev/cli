import path from 'node:path';
import bundledOpenApiDocument from '../../openapi/openapi.json' with { type: 'json' };
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';

/** Environment variable naming a local spec file that replaces the bundled one. */
const CATALOG_FILE_ENVIRONMENT_VARIABLE = 'MODEM_CATALOG_FILE';
/** Upper bound on an override file's bytes, well above the size of the committed spec. */
const MAX_CATALOG_FILE_BYTES = 8 * 1024 * 1024;

/** Where the spec behind the generated commands came from, as discovery reports it in `meta.catalog_source`. */
export type AgentCatalogSource = 'bundled_openapi' | 'local_file';

/** One OpenAPI document the command catalog can be derived from. */
export interface AgentCatalogSpec {
    readonly source: AgentCatalogSource;
    /** The document as JSON text. */
    readonly text: string;
}

/** The committed `openapi/openapi.json`, which the build inlines into the executable. */
export const BUNDLED_AGENT_CATALOG_SPEC: AgentCatalogSpec = {
    source: 'bundled_openapi',
    text: JSON.stringify(bundledOpenApiDocument),
};

/**
 * Reads the spec named by `MODEM_CATALOG_FILE`, or returns undefined when the variable is unset or blank.
 *
 * The override is caller configuration, so a file that cannot be read fails the command with exit 3 and
 * `CLI_CATALOG_FILE_INVALID` rather than falling back to the bundled spec. What the file holds is checked
 * when the catalog is derived from it.
 */
export async function readAgentCatalogOverride(io: CliIo): Promise<AgentCatalogSpec | undefined> {
    const overridePath = io.env[CATALOG_FILE_ENVIRONMENT_VARIABLE]?.trim();
    if (!overridePath) return undefined;
    const absolutePath = path.resolve(overridePath);
    try {
        return { source: 'local_file', text: await io.readFile(absolutePath, { maxBytes: MAX_CATALOG_FILE_BYTES }) };
    } catch (cause) {
        throw new CliExit(`The OpenAPI catalog file named by ${CATALOG_FILE_ENVIRONMENT_VARIABLE} could not be read: ${absolutePath}`, 3, {
            code: 'CLI_CATALOG_FILE_INVALID',
            cause,
        });
    }
}
