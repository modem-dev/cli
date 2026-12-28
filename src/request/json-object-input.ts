import type { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';

/**
 * Reads the value of `--input`: a JSON object literal, `@file`, or `-` for stdin.
 *
 * `inspectSchema` is the command that shows the expected shape, offered when the text is not a JSON object.
 */
export async function readJsonObjectInput<Value>(
    io: CliIo,
    source: string,
    schema: z.ZodType<Value>,
    inspectSchema: CliNextStep,
): Promise<Value> {
    const text = await readInputText(io, source);
    let result: z.ZodSafeParseResult<Value>;
    try {
        result = schema.safeParse(JSON.parse(text));
    } catch {
        throw new CliExit('The input is not valid JSON', 3, { code: 'CLI_INPUT_JSON_INVALID', nextStep: inspectSchema });
    }
    if (result.success) return result.data;
    throw new CliExit('The input must be a JSON object', 3, { code: 'CLI_INPUT_OBJECT_REQUIRED', nextStep: inspectSchema });
}

async function readInputText(io: CliIo, source: string): Promise<string> {
    if (source !== '-' && !source.startsWith('@')) return source;
    if (source === '@') throw createEmptyInputPathError();
    try {
        if (source === '-') return await io.readStdin({ maxBytes: MAX_REQUEST_INPUT_BYTES });
        return await io.readFile(source.slice(1), { maxBytes: MAX_REQUEST_INPUT_BYTES });
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw createUnreadableInputError(source, cause);
    }
}

/** The refusal of a bare `@`, which names no file. */
export function createEmptyInputPathError(): CliExit {
    return new CliExit('The input file path cannot be empty', 3, { code: 'CLI_INPUT_FILE_PATH_EMPTY' });
}

/** The failure to read `@file`, or `-` for stdin. */
export function createUnreadableInputError(source: string, cause: unknown): CliExit {
    const message = source === '-' ? 'The input could not be read from stdin' : `The input file could not be read: ${source.slice(1)}`;
    return new CliExit(message, 3, { code: 'CLI_INPUT_UNREADABLE', cause });
}
