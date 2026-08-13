import { RedactedCredential } from './cli-config.ts';
import { createApiRequestHeaders } from './request-headers.ts';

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
            /^Header contains an invalid control character$/u,
        );
    });
});
