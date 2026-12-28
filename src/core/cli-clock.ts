import { setTimeout as delay } from 'node:timers/promises';

/** Wall-clock time and waiting, injected so polling and token refresh run without real sleeps in tests. */
export interface CliClock {
    /** Milliseconds since the Unix epoch. */
    now(): number;
    /** Resolves after `milliseconds` have passed. */
    sleep(milliseconds: number): Promise<void>;
}

/** The real clock every production command uses. */
export const SYSTEM_CLI_CLOCK: CliClock = {
    now: () => Date.now(),
    sleep: async (milliseconds) => {
        await delay(milliseconds);
    },
};
