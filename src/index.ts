import { runModemCli } from './cli.ts';
import { CliExit } from './core/cli-errors.ts';
import { CliInterrupted, createOutputClosed } from './core/interruption.ts';
import { closeProcessCliPrompts, createProcessCliIo } from './output/cli-output.ts';

/** How long a command may take to report itself after an unexpected exception, before the process gives up on it. */
const CRASH_REPORT_TIMEOUT_MS = 2_000;

/** Ends the command: aborted by a signal, by a reader that closed stdout (`| head`), or by a crash. */
const run = new AbortController();
const io = createProcessCliIo(() => run.abort(createOutputClosed()));
const stopListening = io.onInterrupt((signal) => run.abort(new CliInterrupted(signal)));

let hasFinished = false;
let hasCrashed = false;
let crashTimer: ReturnType<typeof setTimeout> | undefined;
const crashReportOverdue = new Promise<number>((resolve) => {
    const onCrash = (): void => {
        if (hasCrashed) return;
        hasCrashed = true;
        if (hasFinished) {
            reportCrash();
            return;
        }
        // The running command reports this as its own failure, with whatever it knows about a write in flight.
        run.abort(new CliExit('Unexpected CLI failure', 1, { code: 'CLI_UNEXPECTED_FAILURE' }));
        crashTimer = setTimeout(() => resolve(0), CRASH_REPORT_TIMEOUT_MS);
    };
    process.on('uncaughtException', onCrash);
    process.on('unhandledRejection', onCrash);
});

const exitCode = await Promise.race([
    runModemCli(process.argv.slice(2), { io, fetchImplementation: fetch, signal: run.signal }),
    crashReportOverdue,
]);
clearTimeout(crashTimer);
stopListening();
hasFinished = true;
process.exitCode = exitCode;
if (hasCrashed && exitCode === 0) reportCrash();
// A pending read of stdin would keep the process alive after the command has finished.
closeProcessCliPrompts();

/** Reports a crash no command is left to report: one line, never a stack trace. */
function reportCrash(): void {
    process.exitCode = 1;
    try {
        io.writeStderr('error: Unexpected CLI failure\n');
    } catch {
        // With stderr unwritable too, the exit code is all that is left to report with.
    }
}
