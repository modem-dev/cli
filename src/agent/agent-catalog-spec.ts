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
    /** The file it was read from, named in failures. */
    readonly path?: string;
}

/** The committed `openapi/openapi.json`, which the build inlines into the executable. */
export const BUNDLED_AGENT_CATALOG_SPEC: AgentCatalogSpec = {
    source: 'bundled_openapi',
    text: JSON.stringify(bundledOpenApiDocument),
};

/**
 * Reads the spec named by `MODEM_CATALOG_FILE`, or returns undefined when the variable is unset or blank.
 *
 * A file that cannot be read returns the `CLI_CATALOG_FILE_INVALID` failure (exit 3) instead of throwing it:
 * the command tree reports it from every command that needs the catalog, and the other commands still run.
 * The CLI never falls back to the bundled spec. What the file holds is checked when the catalog is derived.
 */
export async function readAgentCatalogOverride(io: CliIo): Promise<AgentCatalogSpec | CliExit | undefined> {
    const overridePath = io.env[CATALOG_FILE_ENVIRONMENT_VARIABLE]?.trim();
    if (!overridePath) return undefined;
    const absolutePath = path.resolve(overridePath);
    try {
        return {
            source: 'local_file',
            path: absolutePath,
            text: await io.readFile(absolutePath, { maxBytes: MAX_CATALOG_FILE_BYTES }),
        };
    } catch (cause) {
        const reason = cause instanceof Error ? cause.message : 'the read failed';
        return new CliExit(
            `The OpenAPI catalog file named by ${CATALOG_FILE_ENVIRONMENT_VARIABLE} could not be read: ${absolutePath} (${reason})`,
            3,
            {
                code: 'CLI_CATALOG_FILE_INVALID',
                safeDetails: { path: absolutePath, reason },
                cause,
            },
        );
    }
}
