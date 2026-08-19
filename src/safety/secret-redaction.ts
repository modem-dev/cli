import { createHash } from 'node:crypto';

/** Conventional credential-bearing field names redacted from decoded JSON values. */
const SENSITIVE_FIELD_NAME_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

/** Fixed non-secret replacement for a decoded JSON subtree that exceeds a traversal budget. */
const TRUNCATED_JSON_SUBTREE_SENTINEL = '[TRUNCATED]';

/** Maximum decoded JSON nesting level retained in a redacted result. */
const MAX_REDACTED_JSON_DEPTH = 100;

/** Maximum number of decoded JSON values visited while producing a redacted result. */
const MAX_REDACTION_VISITED_NODES = 10_000;

/** Maximum UTF-8 bytes retained for an opaque response's parsed media type. */
const MAX_OPAQUE_MEDIA_TYPE_BYTES = 255;

/** RFC token characters accepted on both sides of a retained media type slash. */
const OPAQUE_MEDIA_TYPE_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

interface SecretTextRange {
    readonly start: number;
    readonly end: number;
}

interface PendingJsonValueRedaction {
    readonly kind: 'value';
    readonly assign: (safeValue: DecodedJsonValue) => void;
    readonly depth: number;
    readonly value: DecodedJsonValue;
}

interface PendingJsonArrayRedaction {
    readonly kind: 'array';
    readonly depth: number;
    readonly sourceValues: Iterator<DecodedJsonValue>;
    readonly target: DecodedJsonValue[];
}

interface PendingJsonObjectRedaction {
    readonly kind: 'object';
    readonly depth: number;
    readonly sourceEntries: Iterator<[string, DecodedJsonValue]>;
    readonly target: DecodedJsonObject;
}

type PendingJsonRedaction = PendingJsonValueRedaction | PendingJsonArrayRedaction | PendingJsonObjectRedaction;

/** JSON object decoded from response or request text at an explicit parser boundary. */
export interface DecodedJsonObject {
    readonly [name: string]: DecodedJsonValue;
}

/** Closed set of values that a standards-compliant JSON parser can produce. */
export type DecodedJsonValue = string | number | boolean | null | readonly DecodedJsonValue[] | DecodedJsonObject;

/** A bounded decoded JSON redaction plus whether any source subtree was omitted. */
export interface DecodedJsonRedactionResult {
    readonly redactedValue: DecodedJsonValue;
    readonly wasTruncated: boolean;
}

/** Metadata emitted instead of an opaque or malformed response body. */
export interface OpaqueBodySummary {
    readonly body_omitted: true;
    readonly content_type?: string;
    readonly byte_count: number;
    readonly sha256: string;
}

/** Replaces exact known secrets in decoded text without exposing the original value. */
export function redactKnownSecretText(value: string, secrets: readonly string[]): string {
    const matchedRanges: SecretTextRange[] = [];
    for (const secret of new Set(secrets)) {
        if (!secret) continue;
        let searchIndex = 0;
        while (searchIndex <= value.length - secret.length) {
            const matchIndex = value.indexOf(secret, searchIndex);
            if (matchIndex === -1) break;
            matchedRanges.push({ start: matchIndex, end: matchIndex + secret.length });
            searchIndex = matchIndex + 1;
        }
    }
    if (matchedRanges.length === 0) return value;

    matchedRanges.sort((left, right) => left.start - right.start || right.end - left.end);
    const mergedRanges: SecretTextRange[] = [];
    for (const matchedRange of matchedRanges) {
        const previousRange = mergedRanges.at(-1);
        if (previousRange === undefined || matchedRange.start >= previousRange.end) {
            mergedRanges.push(matchedRange);
            continue;
        }
        if (matchedRange.end > previousRange.end) {
            mergedRanges[mergedRanges.length - 1] = { start: previousRange.start, end: matchedRange.end };
        }
    }

    const safeParts: string[] = [];
    let retainedIndex = 0;
    for (const matchedRange of mergedRanges) {
        safeParts.push(value.slice(retainedIndex, matchedRange.start), '[REDACTED]');
        retainedIndex = matchedRange.end;
    }
    safeParts.push(value.slice(retainedIndex));
    return safeParts.join('');
}

/** Checks decoded JSON strings and keys for known secrets, failing closed if the traversal budget is exceeded. */
export function decodedJsonContainsKnownSecret(value: DecodedJsonValue, secrets: readonly string[]): boolean {
    const knownSecrets = [...new Set(secrets)].filter(Boolean);
    if (knownSecrets.length === 0) return false;

    const pendingValues: DecodedJsonValue[] = [value];
    const visitedContainers = new Set<object>();
    let visitedNodes = 0;
    while (pendingValues.length > 0) {
        visitedNodes += 1;
        if (visitedNodes > MAX_REDACTION_VISITED_NODES) return true;
        const currentValue = pendingValues.pop();
        if (currentValue === undefined) continue;
        if (isDecodedJsonString(currentValue)) {
            if (knownSecrets.some((secret) => currentValue.includes(secret))) return true;
            continue;
        }
        if (!isDecodedJsonContainer(currentValue)) continue;
        if (visitedContainers.has(currentValue)) return true;
        visitedContainers.add(currentValue);
        if (isDecodedJsonArray(currentValue)) {
            pendingValues.push(...currentValue);
            continue;
        }
        for (const [name, childValue] of Object.entries(currentValue)) {
            if (knownSecrets.some((secret) => name.includes(secret))) return true;
            pendingValues.push(childValue);
        }
    }
    return false;
}

/** Checks JSON escape sequences in incomplete text for known secrets and fails closed on invalid escapes. */
export function jsonEscapedTextContainsKnownSecret(value: string, secrets: readonly string[]): boolean {
    const knownSecrets = [...new Set(secrets)].filter(Boolean);
    if (knownSecrets.length === 0 || !value.includes('\\')) return false;

    let decoded = '';
    for (let index = 0; index < value.length; index += 1) {
        const character = value[index];
        if (character !== '\\') {
            decoded += character;
            continue;
        }
        const escape = value[index + 1];
        if (escape === undefined) return true;
        const simpleEscape = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[escape];
        if (simpleEscape !== undefined) {
            decoded += simpleEscape;
            index += 1;
            continue;
        }
        if (escape !== 'u') return true;
        const hexadecimalCodeUnit = value.slice(index + 2, index + 6);
        if (!/^[0-9a-fA-F]{4}$/u.test(hexadecimalCodeUnit)) return true;
        decoded += String.fromCharCode(Number.parseInt(hexadecimalCodeUnit, 16));
        index += 5;
    }
    return knownSecrets.some((secret) => decoded.includes(secret));
}

/** Decodes valid percent-escape runs and checks whether they reveal a known secret. */
export function percentEncodedTextContainsKnownSecret(value: string, secrets: readonly string[]): boolean {
    const knownSecrets = [...new Set(secrets)].filter(Boolean);
    if (knownSecrets.length === 0 || !/%[0-9a-fA-F]{2}/u.test(value)) return false;

    let invalidEncoding = false;
    const decoded = value.replace(/(?:%[0-9a-fA-F]{2})+/gu, (encodedRun) => {
        try {
            return decodeURIComponent(encodedRun);
        } catch {
            invalidEncoding = true;
            return encodedRun;
        }
    });
    if (invalidEncoding) return true;
    return knownSecrets.some((secret) => decoded.includes(secret) || decoded.replaceAll('+', ' ').includes(secret));
}

/** Decodes valid JSON text into the closed JSON domain used by redaction and transport code. */
export function parseDecodedJsonText(serializedJson: string): DecodedJsonValue {
    // SAFETY: JSON.parse either throws or returns only null, booleans, finite numbers, strings, arrays, and string-keyed objects.
    return JSON.parse(serializedJson) as DecodedJsonValue;
}

/** Redacts decoded JSON secrets and reports when traversal budgets omit a source subtree. */
export function createDecodedJsonRedactionResult(value: DecodedJsonValue, secrets: readonly string[]): DecodedJsonRedactionResult {
    let redactedValue: DecodedJsonValue = TRUNCATED_JSON_SUBTREE_SENTINEL;
    let wasTruncated = false;
    let remainingVisitedNodeBudget = MAX_REDACTION_VISITED_NODES - 1;
    const pendingValues: PendingJsonRedaction[] = [
        {
            assign: (safeValue: DecodedJsonValue) => {
                redactedValue = safeValue;
            },
            depth: 0,
            kind: 'value',
            value,
        },
    ];

    while (pendingValues.length > 0) {
        const pendingValue = pendingValues.pop();
        if (!pendingValue) break;

        if (pendingValue.kind === 'array') {
            const { depth, sourceValues, target } = pendingValue;
            const nextValue = sourceValues.next();
            if (nextValue.done) continue;
            const index = target.length;
            target.push(TRUNCATED_JSON_SUBTREE_SENTINEL);
            pendingValues.push(pendingValue);
            pendingValues.push({
                assign: (safeValue: DecodedJsonValue) => {
                    target[index] = safeValue;
                },
                depth,
                kind: 'value',
                value: nextValue.value,
            });
            continue;
        }

        if (pendingValue.kind === 'object') {
            const { depth, sourceEntries, target } = pendingValue;
            const nextProperty = sourceEntries.next();
            if (nextProperty.done) continue;

            const [name, sourceValue] = nextProperty.value;
            const redactedName = redactKnownSecretText(name, secrets);
            pendingValues.push(pendingValue);
            pendingValues.push({
                assign: (safeValue: DecodedJsonValue) => {
                    Object.defineProperty(target, redactedName, {
                        configurable: true,
                        enumerable: true,
                        value: safeValue,
                        writable: true,
                    });
                },
                depth,
                kind: 'value',
                value: SENSITIVE_FIELD_NAME_PATTERN.test(name) ? '[REDACTED]' : sourceValue,
            });
            continue;
        }

        const { assign, depth, value: currentValue } = pendingValue;
        if (depth > MAX_REDACTED_JSON_DEPTH) {
            wasTruncated = true;
            assign(TRUNCATED_JSON_SUBTREE_SENTINEL);
            continue;
        }

        if (isDecodedJsonString(currentValue)) {
            assign(redactKnownSecretText(currentValue, secrets));
            continue;
        }
        if (!isDecodedJsonContainer(currentValue)) {
            assign(currentValue);
            continue;
        }
        if (depth === MAX_REDACTED_JSON_DEPTH) {
            wasTruncated = true;
            assign(TRUNCATED_JSON_SUBTREE_SENTINEL);
            continue;
        }

        if (isDecodedJsonArray(currentValue)) {
            if (currentValue.length > remainingVisitedNodeBudget) {
                wasTruncated = true;
                assign(TRUNCATED_JSON_SUBTREE_SENTINEL);
                continue;
            }
            remainingVisitedNodeBudget -= currentValue.length;

            const safeEntries: DecodedJsonValue[] = [];
            assign(safeEntries);
            pendingValues.push({
                depth: depth + 1,
                kind: 'array',
                sourceValues: currentValue[Symbol.iterator](),
                target: safeEntries,
            });
            continue;
        }

        if (!isDecodedJsonObject(currentValue)) {
            assign(currentValue);
            continue;
        }

        const retainedPropertyCount = countOwnEnumerablePropertiesWithinBudget(currentValue, remainingVisitedNodeBudget);
        if (retainedPropertyCount === undefined) {
            wasTruncated = true;
            assign(TRUNCATED_JSON_SUBTREE_SENTINEL);
            continue;
        }
        remainingVisitedNodeBudget -= retainedPropertyCount;

        const safeRecord: DecodedJsonObject = {};
        assign(safeRecord);
        pendingValues.push({
            depth: depth + 1,
            kind: 'object',
            sourceEntries: Object.entries(currentValue)[Symbol.iterator](),
            target: safeRecord,
        });
    }

    return { redactedValue, wasTruncated };
}

/** Narrows a decoded JSON value to a string without reinterpreting unparsed input. */
function isDecodedJsonString(value: DecodedJsonValue): value is string {
    return Object.prototype.toString.call(value) === '[object String]';
}

/** Narrows a decoded JSON value to one of the two traversable container variants. */
function isDecodedJsonContainer(value: DecodedJsonValue): value is readonly DecodedJsonValue[] | DecodedJsonObject {
    return value !== null && Object(value) === value;
}

/** Narrows a decoded JSON container to its array variant. */
function isDecodedJsonArray(value: DecodedJsonValue): value is readonly DecodedJsonValue[] {
    return Array.isArray(value);
}

/** Narrows a decoded JSON container to its string-keyed object variant. */
function isDecodedJsonObject(value: DecodedJsonValue): value is DecodedJsonObject {
    return value !== null && Object(value) === value && !Array.isArray(value);
}

/** Counts object properties only until the next property would exceed the retained-node budget. */
function countOwnEnumerablePropertiesWithinBudget(value: DecodedJsonObject, maximumCount: number): number | undefined {
    let propertyCount = 0;
    for (const name in value) {
        if (!Object.hasOwn(value, name)) continue;
        propertyCount += 1;
        if (propertyCount > maximumCount) return undefined;
    }
    return propertyCount;
}

/** Redacts decoded JSON secrets within explicit depth and retained-node safety budgets. */
export function redactDecodedJsonSecrets(value: DecodedJsonValue, secrets: readonly string[]): DecodedJsonValue {
    return createDecodedJsonRedactionResult(value, secrets).redactedValue;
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
