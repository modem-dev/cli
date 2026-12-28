import { runModemCli } from './cli.ts';
import { closeProcessCliPrompts, createProcessCliIo } from './output/cli-output.ts';

let exitCode: number | undefined;
// A consumer that closes the pipe early (`| head`) is not an error, but it must not mask one either:
// the broken pipe ends the run successfully only while no failure has been recorded.
const io = createProcessCliIo(() => {
    if (exitCode === undefined) process.exitCode = 0;
});

exitCode = await runModemCli(process.argv.slice(2), { io, fetchImplementation: fetch });
process.exitCode = exitCode;
// An open readline interface on stdin would keep the process alive after the command has finished.
closeProcessCliPrompts();
