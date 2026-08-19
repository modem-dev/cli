import type { Command } from 'commander';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import type { CliSuccessEnvelope } from './cli-output.ts';

const JQ_EXECUTION_TIMEOUT_MS = 30_000;
const MAX_JQ_OUTPUT_BYTES = 64 * 1024 * 1024;
const JQ_ENVIRONMENT_VARIABLE_NAMES = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE'] as const;
type JqEnvironmentVariableName = (typeof JQ_ENVIRONMENT_VARIABLE_NAMES)[number];

/** Adds the shared jq success-projection option and its pre-execution compatibility check. */
export function addJqOutputOption(command: Command): Command {
    return command
        .option('--jq <expression>', 'transform the complete success envelope with system jq')
        .hook('preAction', assertJqOutputCompatible);
}

/** Rejects jq with JSONL before a command reads input, authenticates, or emits records. */
export function assertJqOutputCompatible(actionCommand: Command): void {
    if (actionCommand.getOptionValue('jq') === undefined || actionCommand.getOptionValue('format') !== 'jsonl') return;
    throw new CliExit('--jq cannot be combined with --format jsonl', 3, { code: 'CLI_JQ_JSONL_CONFLICT' });
}

/** Runs the system jq executable against one complete success envelope and returns its exact stdout. */
export async function projectCliSuccessWithJq(io: CliIo, envelope: CliSuccessEnvelope, expression: string): Promise<string> {
    const result = await io.runCommand('jq', ['--', expression], {
        stdin: JSON.stringify(envelope),
        timeoutMs: JQ_EXECUTION_TIMEOUT_MS,
        maximumOutputBytes: MAX_JQ_OUTPUT_BYTES,
        env: createJqEnvironment(io.env),
    });
    if (result.termination === 'spawn_error' && result.errorCode === 'ENOENT') {
        throw new CliExit('The system jq executable was not found', 1, { code: 'CLI_JQ_NOT_FOUND' });
    }
    if (result.code !== 0) {
        const safeDetails = result.termination === undefined ? { jq_exit_code: result.code } : { termination: result.termination };
        throw new CliExit('jq could not transform the command output', 1, {
            code: 'CLI_JQ_FAILED',
            safeDetails,
        });
    }
    return result.stdout;
}

/** Allows executable lookup and locale handling without exposing unrelated parent secrets to jq's `env` builtin. */
function createJqEnvironment(parentEnvironment: CliIo['env']) {
    const environment: Partial<Record<JqEnvironmentVariableName, string>> = {};
    for (const name of JQ_ENVIRONMENT_VARIABLE_NAMES) {
        const value = parentEnvironment[name];
        if (value !== undefined) environment[name] = value;
    }
    return environment;
}
