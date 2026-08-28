import path from 'node:path';
import packageMetadata from '../package.json' with { type: 'json' };

/** Package version rendered by `modem --version` and stamped on artifacts this build produced. */
export const MODEM_CLI_VERSION = packageMetadata.version;

// Package data files sit next to the code that reads them in a checkout (`src/`) and next to the
// bundled entrypoint in a published install (`dist/`). Both are one directory below the package
// root, so these paths stay here at `src/` root rather than in the deeper modules that use them.

/** The committed OpenAPI source of truth read by checkouts and published installs. */
export const BUNDLED_OPENAPI_PATH = path.resolve(import.meta.dirname, '../openapi/openapi.json');

/** The agent skill directory shipped with the package. */
export const MODEM_CLI_SKILL_PATH = path.resolve(import.meta.dirname, '../skills/modem-cli');
