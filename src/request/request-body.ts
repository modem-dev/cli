import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import { createEmptyInputPathError, createUnreadableInputError } from './json-object-input.ts';

/** Reads the single body source as the bytes to send, and validates bodies declared as JSON. */
export async function resolveApiRequestBody(
    data: string | undefined,
    method: string,
    headers: Headers,
    io: CliIo,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (data === undefined) return undefined;
    if (method === 'GET' || method === 'HEAD') throw new CliExit(`${method} requests cannot include a body`, 3);

    let body: Uint8Array<ArrayBuffer>;
    if (data === '@') throw createEmptyInputPathError();
    if (data === '-' || data.startsWith('@')) {
        try {
            body =
                data === '-'
                    ? await io.readStdinBytes(MAX_REQUEST_INPUT_BYTES)
                    : await io.readFileBytes(data.slice(1), MAX_REQUEST_INPUT_BYTES);
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            throw createUnreadableInputError(data, cause);
        }
    } else {
        body = Buffer.from(data);
    }

    const contentType = headers.get('Content-Type');
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType === null || mediaType === 'application/json' || mediaType?.endsWith('+json')) {
        try {
            JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body));
        } catch {
            throw new CliExit('Request body must be valid JSON for the selected Content-Type', 3, { code: 'CLI_INPUT_JSON_INVALID' });
        }
    }
    if (contentType === null) {
        headers.set('Content-Type', 'application/json');
    }
    return body;
}
