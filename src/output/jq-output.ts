import type { Command } from 'commander';
import { CliExit } from '../core/cli-errors.ts';
import type { CliCommandResult, CliIo } from '../core/cli-io.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import type { CliSuccessEnvelope } from './cli-output.ts';

const JQ_EXECUTION_TIMEOUT_MS = 30_000;
const MAX_JQ_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_JQ_STDERR_DETAIL_BYTES = 2_048;
const JQ_ENVIRONMENT_VARIABLE_NAMES = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE'] as const;
type JqEnvironmentVariableName = (typeof JQ_ENVIRONMENT_VARIABLE_NAMES)[number];

/** Adds the shared jq success-projection option and its pre-execution compatibility check. */
export function addJqOutputOption(command: Command): Command {
    return command
        .option('--jq <expression>', 'transform the complete success envelope with system jq')
        .hook('preAction', assertJqOutputCompatible);
}

/** Rejects jq with JSONL before a command reads input, authenticates, or emits records. */
function assertJqOutputCompatible(actionCommand: Command): void {
    if (actionCommand.getOptionValue('jq') === undefined || actionCommand.getOptionValue('format') !== 'jsonl') return;
    throw new CliExit('--jq cannot be combined with --format jsonl', 3, { code: 'CLI_JQ_JSONL_CONFLICT' });
}

/** Runs the system jq executable against one complete success envelope and returns its exact stdout. */
export async function projectCliSuccessWithJq(io: CliIo, envelope: CliSuccessEnvelope, expression: string): Promise<string> {
    let result: CliCommandResult;
    try {
        // jq 1.6 refuses `--` before its filter; the leading space keeps an expression that starts with `-` from
        // being read as an option, and jq ignores it.
        result = await io.runCommand('jq', [` ${expression}`], {
            stdin: JSON.stringify(envelope),
            timeoutMs: JQ_EXECUTION_TIMEOUT_MS,
            maximumOutputBytes: MAX_JQ_OUTPUT_BYTES,
            env: createJqEnvironment(io.env),
        });
    } catch (cause) {
        // Node throws, rather than reporting a failed child, for some executables it cannot start.
        throw createJqUnavailable(cause);
    }
    if (result.termination === 'spawn_error') throw createJqUnavailable(undefined, result.errorCode);
    if (result.code !== 0) {
        const safeDetails = {
            ...(result.termination === undefined ? { jq_exit_code: result.code } : { termination: result.termination }),
            ...describeJqStderr(result.stderr),
        };
        throw new CliExit('jq could not transform the command output', 1, {
            code: 'CLI_JQ_FAILED',
            safeDetails,
        });
    }
    return result.stdout;
}

/** Creates the failure for a jq executable that is missing or that this machine cannot run. */
function createJqUnavailable(cause: unknown, errorCode?: string): CliExit {
    const message = errorCode === 'ENOENT' ? 'The system jq executable was not found' : 'The system jq executable could not be run';
    return new CliExit(message, 1, { code: 'CLI_JQ_NOT_FOUND', safeDetails: { spawn_error: errorCode }, cause });
}

/**
 * jq stderr may only reflect the caller's own expression and the success envelope the caller
 * would have received on stdout, so echoing a bounded, control-escaped excerpt discloses
 * nothing the caller could not already see.
 */
function describeJqStderr(stderr: string) {
    const trimmed = stderr.trim();
    if (trimmed === '') return {};
    const safeText = renderTerminalSafeText(trimmed, { preserveLineFeeds: true });
    const excerpt = truncateToUtf8Bytes(safeText, MAX_JQ_STDERR_DETAIL_BYTES);
    if (excerpt === safeText) return { jq_stderr: safeText };
    return { jq_stderr: excerpt, jq_stderr_truncated: true as const };
}

/** Truncates at a UTF-8 byte budget without ever splitting a code point, so the excerpt stays valid text. */
function truncateToUtf8Bytes(value: string, maximumBytes: number): string {
    if (Buffer.byteLength(value, 'utf8') <= maximumBytes) return value;
    let excerpt = '';
    let usedBytes = 0;
    for (const character of value) {
        const characterBytes = Buffer.byteLength(character, 'utf8');
        if (usedBytes + characterBytes > maximumBytes) break;
        excerpt += character;
        usedBytes += characterBytes;
    }
    return excerpt;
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
