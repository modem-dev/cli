import { CliExit } from './cli-errors.ts';

const FIRST_DELAY_MS = 1_000;
const LONGEST_DELAY_MS = 15_000;

/**
 * How long to wait before polling again after `failures` polls in a row failed with `failure`: doubling from one
 * second to fifteen, and never sooner than the server asked for in `Retry-After` seconds.
 */
export function pollRetryDelayMs(failures: number, failure: CliExit): number {
    return Math.max(requestedRetryDelayMs(failure), Math.min(LONGEST_DELAY_MS, FIRST_DELAY_MS * 2 ** (failures - 1)));
}

/**
 * How long the server asked to be left alone, in `Retry-After` seconds; 0 when it did not say. A poll loop whose
 * deadline comes before that wait is over ends there: asking earlier breaks the request, and asking later the deadline.
 */
export function requestedRetryDelayMs(failure: CliExit): number {
    return /^\d+$/u.test(failure.retryAfter ?? '') ? Number(failure.retryAfter) * 1_000 : 0;
}

/** True for a failed poll that the same request may get past: the thing being waited for is unaffected by it. */
export function isRetryablePollFailure<Cause>(cause: Cause): cause is Cause & CliExit {
    return cause instanceof CliExit && cause.retryable === true;
}
