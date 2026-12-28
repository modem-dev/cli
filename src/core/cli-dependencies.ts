import type { AgentCatalogSpec } from '../agent/agent-catalog-spec.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import type { CliOutputFormat } from '../output/cli-output.ts';
import type { CliClock } from './cli-clock.ts';
import type { CliExit } from './cli-errors.ts';
import type { CliIo } from './cli-io.ts';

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
    /**
     * `fetchImplementation` as it is without `signal`, for the one request whose answer the server gives once and
     * which must be stored even when the command is being stopped. It needs a deadline of its own.
     */
    readonly uninterruptedFetch?: CliFetch;
    readonly usageErrorFormat?: CliOutputFormat;
    /** Time source for polling and token refresh; production uses the system clock. */
    readonly clock?: CliClock;
    /** Aborted when the invocation is to stop. The other dependencies already end what they wait for; see `interruption.ts`. */
    readonly signal?: AbortSignal;
    /**
     * The OpenAPI document generated commands are built from; the bundled one when absent. A failure stands for
     * a document that could not be read: commands that need the catalog throw it.
     */
    readonly catalogSpec?: AgentCatalogSpec | CliExit;
}
