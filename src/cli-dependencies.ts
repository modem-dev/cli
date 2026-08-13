import type { CliIo } from './cli-io.ts';
import type { CliOutputFormat } from './cli-output.ts';
import type { CliFetch } from './http-contracts.ts';

/**
 * Dependencies injected into command construction for deterministic tests.
 *
 * This lives apart from the command tree on purpose: every `register*Command` module needs the type,
 * and the composition root imports every one of those modules, so owning it there would make the
 * whole command layer one import cycle.
 */
export interface CliCommandDependencies {
    readonly io: CliIo;
    readonly fetchImplementation: CliFetch;
    readonly usageErrorFormat?: CliOutputFormat;
}
