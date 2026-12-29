import type { CliFetch } from '../http/http-contracts.ts';
import { SYSTEM_CLI_CLOCK, type CliClock } from './cli-clock.ts';
import { CliExit } from './cli-errors.ts';
import type { CliInterruptSignal, CliIo } from './cli-io.ts';

/**
 * How a run is stopped from outside: one abort signal per invocation, whose reason is the failure to report.
 *
 * Everything a command can wait for (a request, a sleep, an answer on stdin) rejects with that reason, so a
 * stopped command ends through its ordinary failure path: a write reports its idempotency key, a staged file is
 * removed, a lock is released.
 */

/** The person or the program that started the CLI asked it to stop. */
export class CliInterrupted extends CliExit {
    /** The conventional status of a process that ended on this signal: 128 plus the signal number. */
    readonly signalExitCode: number;

    constructor(signal: CliInterruptSignal) {
        super('Interrupted', 1, { code: 'CLI_INTERRUPTED', safeDetails: { signal } });
        this.signalExitCode = signal === 'SIGINT' ? 130 : 143;
    }
}

const OUTPUT_CLOSED_CODE = 'CLI_OUTPUT_CLOSED';

/** The reader of stdout went away (`| head`): the rest of the work has no use. It is never reported. */
export function createOutputClosed(): CliExit {
    return new CliExit('The reader of stdout closed it', 1, { code: OUTPUT_CLOSED_CODE });
}

/** True for the reason {@link createOutputClosed} made, also after a command added its own facts to it. */
export function isOutputClosed(failure: CliExit): boolean {
    return failure.code === OUTPUT_CLOSED_CODE;
}

/** Runs `work` and rejects with the signal's reason as soon as it is aborted, whether or not `work` notices. */
export async function untilAborted<Result>(signal: AbortSignal, work: () => Promise<Result>): Promise<Result> {
    signal.throwIfAborted();
    let stopWaiting = (): void => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => {
            try {
                signal.throwIfAborted();
            } catch (reason) {
                reject(reason);
            }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        stopWaiting = () => signal.removeEventListener('abort', onAbort);
    });
    try {
        return await Promise.race([work(), aborted]);
    } finally {
        stopWaiting();
    }
}

/** The parts of a command's dependencies that can wait. */
interface InterruptibleDependencies {
    readonly io: CliIo;
    readonly fetchImplementation: CliFetch;
    readonly clock?: CliClock;
}

/** The same dependencies, with everything that can wait ended by `signal` and `uninterruptedFetch` for what must not be. */
export function makeInterruptible<Dependencies extends InterruptibleDependencies>(dependencies: Dependencies, signal: AbortSignal) {
    const { io, fetchImplementation } = dependencies;
    const clock = dependencies.clock ?? SYSTEM_CLI_CLOCK;
    const { terminal } = io;
    const interruptibleIo: CliIo = {
        ...io,
        terminal:
            terminal === undefined
                ? undefined
                : {
                      get columns() {
                          return terminal.columns;
                      },
                      get rows() {
                          return terminal.rows;
                      },
                      print: (lines) => terminal.print(lines),
                      openFrame: () => {
                          const frame = terminal.openFrame();
                          return { ...frame, readKey: () => untilAborted(signal, () => frame.readKey()) };
                      },
                  },
        promptLine: (question) => untilAborted(signal, () => io.promptLine(question)),
        readStdin: (options) => untilAborted(signal, () => io.readStdin(options)),
        readStdinBytes: (maximumBytes) => untilAborted(signal, () => io.readStdinBytes(maximumBytes)),
    };
    const interruptibleFetch: CliFetch = (input, init) => {
        const requestSignal = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
        return untilAborted(signal, () => fetchImplementation(input, { ...init, signal: requestSignal }));
    };
    const interruptibleClock: CliClock = {
        now: () => clock.now(),
        sleep: (milliseconds) => untilAborted(signal, () => clock.sleep(milliseconds, signal)),
    };
    return {
        ...dependencies,
        io: interruptibleIo,
        fetchImplementation: interruptibleFetch,
        uninterruptedFetch: fetchImplementation,
        clock: interruptibleClock,
        signal,
    };
}
