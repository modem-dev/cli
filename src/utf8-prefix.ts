/** Longest UTF-8 sequence minus one: the most bytes a cut can ever need to give back to reach a boundary. */
const MAX_UTF8_CONTINUATION_BYTES = 3;

/**
 * Decodes the longest prefix at or below `maximumBytes` ending on a complete UTF-8 code point, so a
 * cut never splits a character into U+FFFD. `undefined` means the bytes are not a valid prefix at
 * all — only reachable when a caller sliced at an arbitrary cursor.
 */
export function decodeUtf8Prefix(
    bytes: Buffer,
    maximumBytes: number,
): { readonly content: string; readonly byteCount: number } | undefined {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const start = Math.min(maximumBytes, bytes.byteLength);
    for (let byteCount = start; byteCount >= Math.max(0, start - MAX_UTF8_CONTINUATION_BYTES); byteCount -= 1) {
        try {
            return { content: decoder.decode(bytes.subarray(0, byteCount)), byteCount };
        } catch {
            continue;
        }
    }
    return undefined;
}
