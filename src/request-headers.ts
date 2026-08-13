import type { RedactedCredential } from './cli-config.ts';
import { CliExit } from './cli-errors.ts';
import { isValidHttpHeaderValue } from './http-header-value.ts';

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
    const headers = new Headers();
    for (const entry of entries) {
        const colonIndex = entry.indexOf(':');
        if (colonIndex <= 0) throw new CliExit('Header must use the form "Name: value"', 3);
        const name = entry.slice(0, colonIndex).trim();
        const rawValue = entry.slice(colonIndex + 1);
        if (!isValidHttpHeaderValue(rawValue)) {
            throw new CliExit('Header contains an invalid control character', 3);
        }
        const value = rawValue.trim();
        if (!name || FORBIDDEN_HEADERS.has(name.toLowerCase())) {
            throw new CliExit(`Header is reserved and cannot be set: ${name || '(empty)'}`, 3);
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
