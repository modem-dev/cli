import { CommanderError } from 'commander';
import { createModemCliCommand } from './api-command.ts';
import { CliExit } from './cli-errors.ts';
import { createProcessCliIo, detectCliOutputFormatArgv, writeCliFailure } from './cli-output.ts';

let commandFailed = false;
// A consumer that closes the pipe early (`| head`) is not an error — but it must not mask one either.
const io = createProcessCliIo(() => {
    if (!commandFailed) process.exitCode = 0;
});
const requestedFormat = detectCliOutputFormatArgv(process.argv);

try {
    await createModemCliCommand({ io, fetchImplementation: fetch, usageErrorFormat: requestedFormat }).parseAsync(process.argv);
} catch (error) {
    commandFailed = true;
    if (error instanceof CommanderError) {
        process.exitCode = error.exitCode === 0 ? 0 : 3;
        // Commander's own stderr is suppressed whenever a format was requested, so every one of those
        // formats needs its failure re-emitted here or the command exits nonzero with no output at all.
        if (error.exitCode !== 0 && requestedFormat !== undefined) {
            writeCliFailure(
                io,
                new CliExit(error.message, 3, {
                    code: 'CLI_USAGE_ERROR',
                    nextSteps: [{ action: 'show_help', argv: ['modem', '--help'] }],
                }),
                requestedFormat,
            );
        }
    } else if (error instanceof CliExit) {
        writeCliFailure(io, error, requestedFormat);
        process.exitCode = error.exitCode;
    } else {
        writeCliFailure(
            io,
            new CliExit('Unexpected CLI failure', 1, {
                code: 'CLI_UNEXPECTED_FAILURE',
                nextSteps: [{ action: 'show_help', argv: ['modem', '--help'] }],
            }),
            requestedFormat,
        );
        process.exitCode = 1;
    }
}
