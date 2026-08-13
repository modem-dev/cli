import { resolveApiRequestUrl } from './request-url.ts';

describe('resolveApiRequestUrl', () => {
    const baseUrl = new URL('https://api.test/api/v1/');

    it.each([
        ['/topics', 'https://api.test/api/v1/topics'],
        ['topics', 'https://api.test/api/v1/topics'],
        ['topics?existing=one', 'https://api.test/api/v1/topics?existing=one'],
    ])('joins %s beneath the preserved API root', (path, expected) => {
        expect(resolveApiRequestUrl(baseUrl, path, []).href).toBe(expected);
    });

    it('preserves path query and appends repeated query entries split at the first equals sign', () => {
        expect(resolveApiRequestUrl(baseUrl, 'topics?a=1', ['a=2', 'token=a=b', 'empty=']).href).toBe(
            'https://api.test/api/v1/topics?a=1&a=2&token=a%3Db&empty=',
        );
    });

    it.each([
        'https://evil.test/path',
        '//evil.test/path',
        '../admin',
        '%2e%2e/admin',
        '%252e%252e/admin',
        '%252525252e%252525252e/admin',
        'topics%2f..%2fadmin',
        'topics#fragment',
        'topics%broken',
        'topics\\admin',
    ])('rejects path escape %s', (path) => {
        expect(() => resolveApiRequestUrl(baseUrl, path, [])).toThrow(/Request path/u);
    });

    it.each(['missing-equals', '=value'])('rejects malformed query entry %s', (queryEntry) => {
        expect(() => resolveApiRequestUrl(baseUrl, 'topics', [queryEntry])).toThrow(/Query entry/u);
    });
});
