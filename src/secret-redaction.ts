import { createHash } from 'node:crypto';

/** Conventional credential-bearing field names redacted from decoded JSON values. */
const SENSITIVE_FIELD_NAME_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

/** Metadata emitted instead of an opaque or malformed response body. */
export interface OpaqueBodySummary {
    readonly body_omitted: true;
    readonly content_type?: string;
    readonly byte_count: number;
    readonly sha256: string;
}

/** Replaces exact known secrets in decoded text without exposing the original value. */
export function redactKnownSecretText(value: string, secrets: readonly string[]): string {
    return secrets.reduce((safeValue, secret) => (secret ? safeValue.replaceAll(secret, '[REDACTED]') : safeValue), value);
}

/** Recursively redacts credential-shaped fields and exact known secrets after JSON decoding. */
export function redactDecodedJsonSecrets(value: unknown, secrets: readonly string[]): unknown {
    if (typeof value === 'string') return redactKnownSecretText(value, secrets);
    if (Array.isArray(value)) return value.map((entry: unknown) => redactDecodedJsonSecrets(entry, secrets));
    if (value === null || typeof value !== 'object') return value;

    return Object.fromEntries(
        Object.entries(value).map(([name, entry]) => [
            name,
            SENSITIVE_FIELD_NAME_PATTERN.test(name) ? '[REDACTED]' : redactDecodedJsonSecrets(entry, secrets),
        ]),
    );
}

/** Describes an omitted opaque body without retaining any attacker-controlled body bytes. */
export function summarizeOpaqueBody(headers: Headers, rawText: string): OpaqueBodySummary {
    const contentType = headers.get('content-type')?.trim();
    return {
        body_omitted: true,
        ...(contentType ? { content_type: contentType } : {}),
        byte_count: Buffer.byteLength(rawText),
        sha256: createHash('sha256').update(rawText).digest('hex'),
    };
}
