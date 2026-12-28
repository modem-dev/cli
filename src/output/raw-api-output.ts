import type { CliIo } from '../core/cli-io.ts';
import type { CliHttpResponse } from '../http/http-contracts.ts';
import { isJsonDeeperThan, MAX_JSON_DEPTH } from '../safety/secret-redaction.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { resolveCliOutputFormat, writeRawCliResponseBody, type CliOutputFormat } from './cli-output.ts';

/**
 * Writes a raw API response body to stdout: the server's own bytes, unless indented JSON was asked for or is
 * being read on a terminal. Indenting changes only the whitespace between tokens. It resolves once stdout took
 * everything, so a write whose response was not delivered can say so.
 */
export async function writeRawApiResponse(io: CliIo, response: CliHttpResponse, format: CliOutputFormat | undefined): Promise<void> {
    writeUnflushedResponse(io, response, format);
    await io.flushOutput();
}

function writeUnflushedResponse(io: CliIo, response: CliHttpResponse, format: CliOutputFormat | undefined): void {
    const { parsedBody, rawText } = response;
    const isIndented = resolveCliOutputFormat(io, format) !== 'json';
    if (isIndented && parsedBody !== undefined && !isJsonDeeperThan(parsedBody, MAX_JSON_DEPTH)) {
        const indented = `${indentJsonText(rawText)}\n`;
        io.writeStdout(io.stdoutIsTTY ? renderTerminalSafeText(indented, { preserveLineFeeds: true }) : indented);
        return;
    }
    writeRawCliResponseBody(io, response);
    if (io.stdoutIsTTY && rawText !== '' && !rawText.endsWith('\n')) io.writeStdout('\n');
}

/** Indents valid JSON text by two spaces without decoding it, so every number and string stays as it was written. */
function indentJsonText(json: string): string {
    const parts: string[] = [];
    let depth = 0;
    let index = 0;
    const skipWhitespace = (): void => {
        while (' \t\r\n'.includes(json[index] ?? 'end')) index += 1;
    };
    const breakLine = (): void => {
        parts.push('\n', '  '.repeat(depth));
    };
    for (skipWhitespace(); index < json.length; skipWhitespace()) {
        const character = json[index] ?? '';
        const start = index;
        index += 1;
        if (character === '"') {
            while (json[index] !== '"') index += json[index] === '\\' ? 2 : 1;
            index += 1;
            parts.push(json.slice(start, index));
        } else if (character === '{' || character === '[') {
            parts.push(character);
            skipWhitespace();
            if (json[index] === '}' || json[index] === ']') {
                parts.push(json[index] ?? '');
                index += 1;
            } else {
                depth += 1;
                breakLine();
            }
        } else if (character === '}' || character === ']') {
            depth -= 1;
            breakLine();
            parts.push(character);
        } else if (character === ',') {
            parts.push(character);
            breakLine();
        } else {
            parts.push(character === ':' ? ': ' : character);
        }
    }
    return parts.join('');
}
