import { createApiRequestHeaders } from './request-headers.ts';

describe('createApiRequestHeaders', () => {
    it('preserves allowed repeated headers', () => {
        const headers = createApiRequestHeaders(['Accept: application/json', 'X-Tag: one', 'X-Tag: two']);

        expect(headers.get('X-Tag')).toBe('one, two');
    });

    it('never adds authorization itself; the session fetch does', () => {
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
        'Keep-Alive: timeout=5',
        'Expect: 100-continue',
        'Upgrade: h2c',
        'TE: trailers',
        'Trailer: X-Test',
        'IDEMPOTENCY-KEY: other',
        'X-Test: bad\r\nInjected: yes',
        'X-Test: bad\u0001value',
        'X-Test: bad\u007fvalue',
        'missing-colon',
    ])('rejects unsafe header %s', (header) => {
        expect(() => createApiRequestHeaders([header])).toThrow(/Header/u);
    });

    it('does not reflect rejected header field values in errors', () => {
        expect(() => createApiRequestHeaders(['X-Test: sensitive\u0001value'])).toThrow(/^Header contains an invalid value$/u);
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

    it('leaves the number and size of headers to the server', () => {
        const headers = createApiRequestHeaders([...Array.from({ length: 100 }, () => 'X-Tag: one'), `X-Large: ${'a'.repeat(20_000)}`]);

        expect(headers.get('X-Tag')?.split(', ')).toHaveLength(100);
        expect(headers.get('X-Large')).toHaveLength(20_000);
    });
});
