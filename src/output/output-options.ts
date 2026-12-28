import type { Command } from 'commander';
import type { ArgvPinner } from '../auth/profile-argv.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { applyJsonFormatAlias, parseCliOutputFormat, type CliOutputFormat, type CliSuccessMeta } from './cli-output.ts';
import { writeCommandPayload } from './command-output.ts';
import { addJqOutputOption } from './jq-output.ts';

/** Help for `--format` on every command that emits one result document. */
export const FORMAT_OPTION_DESCRIPTION = 'text, json, or pretty (default: text on a terminal, json otherwise)';
/** Help for `--format` on the lists that can also stream their records. */
export const LIST_FORMAT_OPTION_DESCRIPTION =
    'text, json, pretty, or jsonl, which streams all pages (default: text on a terminal, json otherwise)';

/** The output controls every hand-written command shares. */
export interface CommandOutputOptions {
    readonly format?: CliOutputFormat;
    readonly jq?: string;
}

/**
 * Adds `--format`, `--json` and `--jq` to a command that emits one result document.
 *
 * These commands have no record stream, so JSONL is refused before the command does anything.
 */
export function addCommandOutputOptions(command: Command): Command {
    return addJqOutputOption(
        command
            .option('--format <format>', FORMAT_OPTION_DESCRIPTION, parseCliOutputFormat)
            .option('--json', 'alias for --format json')
            .hook('preAction', (actionCommand) => {
                if (actionCommand.getOptionValue('format') === 'jsonl') {
                    throw new CliExit('This command emits one result, not a record stream; use --format json', 3, {
                        code: 'CLI_JSONL_REQUIRES_RECORDS',
                    });
                }
                applyJsonFormatAlias(actionCommand);
            }),
    );
}

/** One command result: the payload, the operation that produced it, and how a person reads it. */
export interface CommandResult<Payload> {
    readonly operationId: string;
    readonly payload: Payload;
    readonly meta?: Readonly<CliSuccessMeta>;
    /** Renders the payload as text for a terminal; omitted, the generic renderer is used. */
    readonly renderText?: (payload: Payload, pin: ArgvPinner) => string;
}

/** Writes one command result through the standard output contract. */
export function writeCommandResult<Payload>(io: CliIo, result: CommandResult<Payload>, options: CommandOutputOptions): Promise<void> {
    return writeCommandPayload(io, {
        payload: result.payload,
        meta: { ...result.meta, operation_id: result.operationId },
        format: options.format,
        jq: options.jq,
        renderText: result.renderText,
    });
}
