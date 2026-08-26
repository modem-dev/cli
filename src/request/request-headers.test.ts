import { RedactedCredential } from '../auth/cli-config.ts';
import {
    createApiRequestHeaders,
    MAX_API_REQUEST_HEADER_ENTRIES,
    MAX_API_REQUEST_HEADER_ENTRY_BYTES,
    MAX_API_REQUEST_HEADER_TOTAL_BYTES,
} from './request-headers.ts';

describe('createApiRequestHeaders', () => {
    it('sets the exact Bearer shape and preserves allowed repeated headers', () => {
        const headers = createApiRequestHeaders(['Accept: application/json', 'X-Tag: one', 'X-Tag: two'], new RedactedCredential('secret'));

        expect(headers.get('Authorization')).toBe('Bearer secret');
        expect(headers.get('X-Tag')).toBe('one, two');
    });

    it('omits authorization when no credential is supplied', () => {
        const headers = createApiRequestHeaders(['Accept: application/json']);

        expect(headers.get('Accept')).toBe('application/json');
        expect(headers.has('Authorization')).toBe(false);
    });

    it.each([
        'Authorization: other',
        'proxy-authorization: other',
        'Cookie: x=1',
        'Host: evil.test',
        'Content-Length: 5',
        'Transfer-Encoding: chunked',
        'Connection: close',
        'Upgrade: h2c',
        'TE: trailers',
        'Trailer: X-Test',
        'IDEMPOTENCY-KEY: other',
        'X-Test: bad\r\nInjected: yes',
        'X-Test: bad\u0001value',
        'X-Test: bad\u007fvalue',
        'missing-colon',
    ])('rejects unsafe header %s', (header) => {
        expect(() => createApiRequestHeaders([header], new RedactedCredential('secret'))).toThrow(/Header/u);
    });

    it('does not reflect rejected header field values in errors', () => {
        expect(() => createApiRequestHeaders(['X-Test: sensitive\u0001value'], new RedactedCredential('secret'))).toThrow(
            /^Header contains an invalid value$/u,
        );
    });

    it.each([
        ['duplicate', ['Content-Type: application/json', 'content-type: text/plain']],
        ['list', ['Content-Type: application/json, text/plain']],
        ['empty', ['Content-Type: ']],
    ])('rejects a %s Content-Type header', (_case, entries) => {
        expect(() => createApiRequestHeaders(entries)).toThrow(
            expect.objectContaining({ code: 'CLI_REQUEST_CONTENT_TYPE_INVALID', exitCode: 3 }),
        );
    });

    it('rejects excessive header cardinality before parsing entries', () => {
        const entries = Array.from({ length: MAX_API_REQUEST_HEADER_ENTRIES + 1 }, () => 'X-Test: value');

        expect(() => createApiRequestHeaders(entries)).toThrow(
            expect.objectContaining({ code: 'CLI_REQUEST_HEADERS_TOO_MANY', exitCode: 3 }),
        );
    });

    it('measures individual header limits in UTF-8 bytes without reflecting the value', () => {
        const oversizedEntry = `X-Test: ${'💥'.repeat(Math.ceil(MAX_API_REQUEST_HEADER_ENTRY_BYTES / 4))}`;

        expect(() => createApiRequestHeaders([oversizedEntry])).toThrow(
            expect.objectContaining({
                code: 'CLI_REQUEST_HEADER_TOO_LARGE',
                safeDetails: expect.objectContaining({ maximum_bytes: MAX_API_REQUEST_HEADER_ENTRY_BYTES }),
            }),
        );
    });

    it('rejects excessive cumulative header bytes even when every entry is individually bounded', () => {
        const entry = `X-Test: ${'a'.repeat(Math.floor(MAX_API_REQUEST_HEADER_TOTAL_BYTES / 4) - Buffer.byteLength('X-Test: '))}`;

        expect(() => createApiRequestHeaders(Array.from({ length: 5 }, () => entry))).toThrow(
            expect.objectContaining({
                code: 'CLI_REQUEST_HEADERS_TOO_LARGE',
                safeDetails: expect.objectContaining({ maximum_bytes: MAX_API_REQUEST_HEADER_TOTAL_BYTES }),
            }),
        );
    });
});
