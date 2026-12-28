import { createHash } from 'node:crypto';

const REDACTED = '[REDACTED]';

/**
 * Deepest JSON nesting the CLI validates, renders or re-serialises. Those steps recurse and run out of stack
 * near 2,000 levels, so a deeper value is refused by name instead; API records nest a handful of levels.
 */
export const MAX_JSON_DEPTH = 1_000;

/** Maximum UTF-8 bytes retained for an opaque response's parsed media type. */
const MAX_OPAQUE_MEDIA_TYPE_BYTES = 255;

/** RFC token characters accepted on both sides of a retained media type slash. */
const OPAQUE_MEDIA_TYPE_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

interface SecretTextRange {
    readonly start: number;
    readonly end: number;
}

/** JSON object decoded from response or request text at an explicit parser boundary. */
export interface DecodedJsonObject {
    readonly [name: string]: DecodedJsonValue;
}

/** Closed set of values that a standards-compliant JSON parser can produce. */
export type DecodedJsonValue = string | number | boolean | null | readonly DecodedJsonValue[] | DecodedJsonObject;

/** A container whose children are still to be copied into `target`. */
type PendingJsonCopy =
    | { readonly kind: 'array'; readonly source: readonly DecodedJsonValue[]; readonly target: DecodedJsonValue[] }
    | { readonly kind: 'object'; readonly source: DecodedJsonObject; readonly target: DecodedJsonObject };

/** Metadata emitted instead of an opaque or malformed response body. */
export interface OpaqueBodySummary {
    readonly body_omitted: true;
    readonly content_type?: string;
    readonly byte_count: number;
    readonly sha256: string;
}

/** Replaces known secrets in decoded text, in every spelling {@link listSecretSpellings} names. */
export function redactKnownSecretText(value: string, secrets: readonly string[]): string {
    return redactSpellings(value, listSecretSpellings(secrets));
}

/**
 * The characters that percent-encoders leave as they are: `encodeURIComponent`, RFC 3986, HTML forms, an encoder
 * that keeps only letters and digits, and one that keeps nothing. Tokens and API keys rarely hold a character the
 * first three change, so the last two are the ones that matter for them.
 */
const PERCENT_ENCODER_KEPT_CHARACTERS = [/[\w.!~*'()-]/u, /[\w.~-]/u, /[\w.*-]/u, /[A-Za-z0-9]/u, /(?!)/u] as const;

/**
 * Every way a server may write a secret it repeats: as it is, as a JSON string escapes it (only where it must, or
 * throughout), and percent-encoded, with hexadecimal digits in either case. Every check for a secret uses this list.
 */
function listSecretSpellings(secrets: readonly string[]): readonly string[] {
    const spellings = new Set<string>();
    for (const secret of secrets) {
        if (!secret) continue;
        spellings.add(secret);
        spellings.add(JSON.stringify(secret).slice(1, -1));
        const codeUnits = Array.from({ length: secret.length }, (_, index) => secret.charCodeAt(index).toString(16).padStart(4, '0'));
        spellings.add(codeUnits.map((hex) => `\\u${hex}`).join(''));
        spellings.add(codeUnits.map((hex) => `\\u${hex.toUpperCase()}`).join(''));
        const bytes = Array.from(Buffer.from(secret), (byte) => ({
            character: String.fromCharCode(byte),
            hex: byte.toString(16).padStart(2, '0'),
        }));
        for (const kept of PERCENT_ENCODER_KEPT_CHARACTERS) {
            const lowerCase = bytes.map(({ character, hex }) => (kept.test(character) ? character : `%${hex}`)).join('');
            const upperCase = bytes.map(({ character, hex }) => (kept.test(character) ? character : `%${hex.toUpperCase()}`)).join('');
            for (const encoded of [lowerCase, upperCase]) spellings.add(encoded).add(encoded.replaceAll('%20', '+'));
        }
    }
    return [...spellings];
}

function redactSpellings(value: string, spellings: readonly string[]): string {
    const secretRanges = findSecretRanges(value, spellings);
    if (secretRanges.length === 0) return value;
    const safeParts: string[] = [];
    let retainedIndex = 0;
    for (const range of secretRanges) {
        const isUtf16 = value.slice(range.start, range.end).includes('\0');
        safeParts.push(value.slice(retainedIndex, range.start), isUtf16 ? toUtf16ByteText(REDACTED) : REDACTED);
        retainedIndex = range.end;
    }
    safeParts.push(value.slice(retainedIndex));
    return safeParts.join('');
}

/** Locates every occurrence of every spelling, merging the ones that overlap, in order. */
function findSecretRanges(value: string, spellings: readonly string[]): readonly SecretTextRange[] {
    const matchedRanges: SecretTextRange[] = [];
    for (const spelling of spellings) {
        let matchIndex = value.indexOf(spelling);
        while (matchIndex !== -1) {
            matchedRanges.push({ start: matchIndex, end: matchIndex + spelling.length });
            matchIndex = value.indexOf(spelling, matchIndex + 1);
        }
    }
    if (matchedRanges.length < 2) return matchedRanges;

    matchedRanges.sort((left, right) => left.start - right.start || right.end - left.end);
    const mergedRanges: SecretTextRange[] = [];
    for (const matchedRange of matchedRanges) {
        const previousRange = mergedRanges.at(-1);
        if (previousRange === undefined || matchedRange.start >= previousRange.end) {
            mergedRanges.push(matchedRange);
        } else if (matchedRange.end > previousRange.end) {
            mergedRanges[mergedRanges.length - 1] = { start: previousRange.start, end: matchedRange.end };
        }
    }
    return mergedRanges;
}

/** Replaces known secrets in a complete body, leaving every other byte; returns `bytes` itself when none occurs. */
export function redactSecretBytes(bytes: Uint8Array, secrets: readonly string[]): Uint8Array {
    const text = toByteText(bytes);
    const redactedText = redactSpellings(text, listSecretByteTexts(secrets));
    return redactedText === text ? bytes : Buffer.from(redactedText, 'latin1');
}

/** Replaces known secrets in a body that arrives in chunks. */
export interface SecretByteRedactor {
    /** Takes the next chunk and returns the bytes that can no longer be part of a secret. */
    redact(chunk: Uint8Array): Uint8Array;
    /** Returns the bytes still held back once the body has ended. */
    finish(): Uint8Array;
}

/** Creates a redactor that holds back only the tail a secret could still continue from; `getSecrets` is read per chunk. */
export function createSecretByteRedactor(getSecrets: () => readonly string[]): SecretByteRedactor {
    let heldText = '';
    let knownSecrets: readonly string[] = [];
    let spellings: readonly string[] = [];
    // A body has many chunks and its secrets seldom change, so they are spelled out only when they do.
    const readSpellings = (): readonly string[] => {
        const secrets = getSecrets();
        if (secrets.length !== knownSecrets.length || secrets.some((secret, index) => secret !== knownSecrets[index])) {
            knownSecrets = [...secrets];
            spellings = listSecretByteTexts(knownSecrets);
        }
        return spellings;
    };
    return {
        redact: (chunk) => {
            const byteTexts = readSpellings();
            const longestSecret = Math.max(1, ...byteTexts.map((byteText) => byteText.length));
            const text = heldText + toByteText(chunk);
            let releasedLength = Math.max(0, text.length - (longestSecret - 1));
            for (const range of findSecretRanges(text, byteTexts)) {
                if (range.start < releasedLength && range.end > releasedLength) releasedLength = range.start;
            }
            heldText = text.slice(releasedLength);
            return Buffer.from(redactSpellings(text.slice(0, releasedLength), byteTexts), 'latin1');
        },
        finish: () => {
            const text = redactSpellings(heldText, readSpellings());
            heldText = '';
            return Buffer.from(text, 'latin1');
        },
    };
}

/** Views bytes as text with one character per byte, so replacing part of it cannot change the rest. */
function toByteText(bytes: Uint8Array): string {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

/** The byte sequences each secret appears as in a body, whatever charset the body declares: UTF-8 and UTF-16. */
function listSecretByteTexts(secrets: readonly string[]): readonly string[] {
    return listSecretSpellings(secrets).flatMap((spelling) => [toByteText(Buffer.from(spelling)), toUtf16ByteText(spelling)]);
}

/**
 * The bytes UTF-16 text has in both byte orders: from its first character's low byte to its last one's, with a zero
 * between each two. Matching and replacing exactly these keeps the text around them aligned. A credential is sent in
 * a header, so it has no character whose high byte is not zero.
 */
function toUtf16ByteText(text: string): string {
    return text.split('').join('\0');
}

/** Decodes valid JSON text into the closed JSON domain used by redaction and transport code. */
export function parseDecodedJsonText(serializedJson: string): DecodedJsonValue {
    // SAFETY: JSON.parse either throws or returns only null, booleans, finite numbers, strings, arrays, and string-keyed objects.
    return JSON.parse(serializedJson) as DecodedJsonValue;
}

/**
 * Replaces known secrets in every string and property name, returning `value` itself when none occurs.
 * Nothing else is changed or left out, whatever the size, and nesting depth costs no stack.
 */
export function redactDecodedJsonSecrets(value: DecodedJsonValue, secrets: readonly string[]): DecodedJsonValue {
    const spellings = listSecretSpellings(secrets);
    if (spellings.length === 0) return value;
    const pendingCopies: PendingJsonCopy[] = [];
    let secretFound = false;
    const redactText = (text: string): string => {
        const redactedText = redactSpellings(text, spellings);
        if (redactedText !== text) secretFound = true;
        return redactedText;
    };
    const copyValue = (source: DecodedJsonValue): DecodedJsonValue => {
        if (isDecodedJsonString(source)) return redactText(source);
        if (isDecodedJsonArray(source)) {
            const target: DecodedJsonValue[] = [];
            pendingCopies.push({ kind: 'array', source, target });
            return target;
        }
        if (isDecodedJsonObject(source)) {
            const target: DecodedJsonObject = {};
            pendingCopies.push({ kind: 'object', source, target });
            return target;
        }
        return source;
    };

    const redactedValue = copyValue(value);
    for (let pending = pendingCopies.pop(); pending !== undefined; pending = pendingCopies.pop()) {
        if (pending.kind === 'array') {
            for (const child of pending.source) pending.target.push(copyValue(child));
            continue;
        }
        for (const [name, child] of Object.entries(pending.source)) {
            // Defined, not assigned: a server may name a property `__proto__`.
            Object.defineProperty(pending.target, redactText(name), {
                configurable: true,
                enumerable: true,
                value: copyValue(child),
                writable: true,
            });
        }
    }
    return secretFound ? redactedValue : value;
}

/** Reports whether arrays and objects nest more than `maximumDepth` levels, without recursing. */
export function isJsonDeeperThan(value: DecodedJsonValue, maximumDepth: number): boolean {
    let level: readonly DecodedJsonValue[] = isDecodedJsonArray(value) || isDecodedJsonObject(value) ? [value] : [];
    for (let depth = 1; level.length > 0; depth += 1) {
        if (depth > maximumDepth) return true;
        const nextLevel: DecodedJsonValue[] = [];
        for (const container of level) {
            const children = isDecodedJsonArray(container) ? container : isDecodedJsonObject(container) ? Object.values(container) : [];
            for (const child of children) if (isDecodedJsonArray(child) || isDecodedJsonObject(child)) nextLevel.push(child);
        }
        level = nextLevel;
    }
    return false;
}

/** Narrows a decoded JSON value to a string without reinterpreting unparsed input. */
function isDecodedJsonString(value: DecodedJsonValue): value is string {
    return Object.prototype.toString.call(value) === '[object String]';
}

/** Narrows a decoded JSON value to its array variant. */
function isDecodedJsonArray(value: DecodedJsonValue): value is readonly DecodedJsonValue[] {
    return Array.isArray(value);
}

/** Narrows a decoded JSON value to its string-keyed object variant. */
function isDecodedJsonObject(value: DecodedJsonValue): value is DecodedJsonObject {
    return value !== null && Object(value) === value && !Array.isArray(value);
}

/** Retains only a bounded media type token after exact-secret redaction; parameters and invalid values are omitted. */
export function sanitizeResponseContentType(headers: Headers, secrets: readonly string[] = []): string | undefined {
    const declaredMediaType = headers.get('content-type')?.split(';', 1)[0]?.trim();
    if (!declaredMediaType) return undefined;
    const safeMediaType = redactKnownSecretText(declaredMediaType, secrets);
    if (Buffer.byteLength(safeMediaType) > MAX_OPAQUE_MEDIA_TYPE_BYTES || !OPAQUE_MEDIA_TYPE_PATTERN.test(safeMediaType)) {
        return undefined;
    }
    return safeMediaType.toLowerCase();
}

/** Describes an omitted opaque body without retaining attacker-controlled body bytes or media-type parameters. */
export function summarizeOpaqueBody(headers: Headers, rawBody: string | Uint8Array, secrets: readonly string[] = []): OpaqueBodySummary {
    const contentType = sanitizeResponseContentType(headers, secrets);
    const rawBytes = Buffer.from(rawBody);
    const byteCount = rawBytes.byteLength;
    const sha256 = createHash('sha256').update(rawBytes).digest('hex');
    if (contentType) return { body_omitted: true, content_type: contentType, byte_count: byteCount, sha256 };
    return { body_omitted: true, byte_count: byteCount, sha256 };
}
