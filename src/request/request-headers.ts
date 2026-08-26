import type { RedactedCredential } from '../auth/cli-config.ts';
import { CliExit } from '../core/cli-errors.ts';
import { isValidHttpHeaderValue } from '../http/http-header-value.ts';

/** Maximum number of user-supplied HTTP header entries accepted for one API request. */
export const MAX_API_REQUEST_HEADER_ENTRIES = 64;

/** Maximum UTF-8 bytes accepted in one user-supplied HTTP header entry. */
export const MAX_API_REQUEST_HEADER_ENTRY_BYTES = 16 * 1024;

/** Maximum cumulative UTF-8 bytes accepted across user-supplied HTTP header entries. */
export const MAX_API_REQUEST_HEADER_TOTAL_BYTES = 64 * 1024;

const FORBIDDEN_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'host',
    'content-length',
    'transfer-encoding',
    'connection',
    'upgrade',
    'te',
    'trailer',
    'idempotency-key',
]);

/** Parses repeated user headers while protecting transport fields, adding authentication when supplied. */
export function createApiRequestHeaders(entries: readonly string[], credential?: RedactedCredential): Headers {
    assertApiRequestHeaderLimits(entries);
    const headers = new Headers();
    for (const entry of entries) {
        const colonIndex = entry.indexOf(':');
        if (colonIndex <= 0) throw new CliExit('Header must use the form "Name: value"', 3);
        const name = entry.slice(0, colonIndex).trim();
        const rawValue = entry.slice(colonIndex + 1);
        if (!isValidHttpHeaderValue(rawValue)) {
            throw new CliExit('Header contains an invalid value', 3);
        }
        const value = rawValue.trim();
        const normalizedName = name.toLowerCase();
        if (!name || FORBIDDEN_HEADERS.has(normalizedName)) {
            throw new CliExit(`Header is reserved and cannot be set: ${name || '(empty)'}`, 3);
        }
        if (normalizedName === 'content-type' && (headers.has(name) || !value || value.split(';', 1)[0]?.includes(','))) {
            throw new CliExit('Content-Type header must name one media type and cannot be repeated', 3, {
                code: 'CLI_REQUEST_CONTENT_TYPE_INVALID',
            });
        }
        try {
            headers.append(name, value);
        } catch {
            throw new CliExit('Header name or value is invalid', 3);
        }
    }
    if (credential !== undefined) headers.set('Authorization', `Bearer ${credential.reveal()}`);
    return headers;
}

/** Enforces low-cardinality UTF-8 byte limits before parsing or copying user header entries. */
export function assertApiRequestHeaderLimits(entries: readonly string[]): void {
    if (entries.length > MAX_API_REQUEST_HEADER_ENTRIES) {
        throw new CliExit(`Request headers exceeded the ${MAX_API_REQUEST_HEADER_ENTRIES}-entry limit`, 3, {
            code: 'CLI_REQUEST_HEADERS_TOO_MANY',
            safeDetails: { maximum_entries: MAX_API_REQUEST_HEADER_ENTRIES, received_entries: entries.length },
        });
    }

    let totalBytes = 0;
    for (const entry of entries) {
        const entryBytes = Buffer.byteLength(entry);
        if (entryBytes > MAX_API_REQUEST_HEADER_ENTRY_BYTES) {
            throw new CliExit(`Request header exceeded the ${MAX_API_REQUEST_HEADER_ENTRY_BYTES}-byte limit`, 3, {
                code: 'CLI_REQUEST_HEADER_TOO_LARGE',
                safeDetails: { maximum_bytes: MAX_API_REQUEST_HEADER_ENTRY_BYTES, received_bytes: entryBytes },
            });
        }
        totalBytes += entryBytes;
        if (totalBytes > MAX_API_REQUEST_HEADER_TOTAL_BYTES) {
            throw new CliExit(`Request headers exceeded the ${MAX_API_REQUEST_HEADER_TOTAL_BYTES}-byte cumulative limit`, 3, {
                code: 'CLI_REQUEST_HEADERS_TOO_LARGE',
                safeDetails: { maximum_bytes: MAX_API_REQUEST_HEADER_TOTAL_BYTES, received_bytes: totalBytes },
            });
        }
    }
}
