import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import { assertRecoveryArtifactFresh, assertRecoveryInputSha256 } from './recovery-input.ts';

/** Reads the single body source and validates bodies declared as JSON. */
export async function resolveApiRequestBody(
    data: string | undefined,
    method: string,
    headers: Headers,
    io: CliIo,
    expectedSha256?: string,
): Promise<string | undefined> {
    if (data === undefined) {
        if (expectedSha256 !== undefined) {
            throw new CliExit('--data-sha256 requires --data', 3, { code: 'CLI_API_DATA_REQUIRED' });
        }
        return undefined;
    }
    if (method === 'GET' || method === 'HEAD') throw new CliExit(`${method} requests cannot include a body`, 3);

    let body: string;
    if (data === '-') {
        body = await io.readStdin({ maxBytes: MAX_REQUEST_INPUT_BYTES });
    } else if (data.startsWith('@')) {
        const filePath = data.slice(1);
        if (!filePath) throw new CliExit('Body file path cannot be empty', 3);
        await assertRecoveryArtifactFresh(io, filePath);
        try {
            body = await io.readFile(filePath, { maxBytes: MAX_REQUEST_INPUT_BYTES });
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            throw new CliExit(`Body file could not be read: ${filePath}`, 3);
        }
    } else {
        body = data;
    }

    assertRecoveryInputSha256(body, expectedSha256, 'Request body');

    const contentType = headers.get('Content-Type');
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType === null || mediaType === 'application/json' || mediaType?.endsWith('+json')) {
        try {
            JSON.parse(body);
        } catch {
            throw new CliExit('Request body must be valid JSON for the selected Content-Type', 3);
        }
    }
    if (contentType === null) {
        headers.set('Content-Type', 'application/json');
    }
    return body;
}
