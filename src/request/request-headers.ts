import { CliExit } from '../core/cli-errors.ts';
import { isValidHttpHeaderValue } from '../http/http-header-value.ts';

/** Headers the CLI or the HTTP client owns; the client rejects a request that sets some of them. */
const FORBIDDEN_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'host',
    'content-length',
    'transfer-encoding',
    'connection',
    'keep-alive',
    'expect',
    'upgrade',
    'te',
    'trailer',
    'idempotency-key',
]);

/** Parses repeated user headers while protecting transport and authentication fields. */
export function createApiRequestHeaders(entries: readonly string[]): Headers {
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
    return headers;
}
