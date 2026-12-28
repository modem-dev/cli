import {
    createSecretByteRedactor,
    isJsonDeeperThan,
    parseDecodedJsonText,
    redactDecodedJsonSecrets,
    redactKnownSecretText,
    redactSecretBytes,
    summarizeOpaqueBody,
    type DecodedJsonValue,
} from './secret-redaction.ts';

describe('decoded secret redaction', () => {
    it('redacts JSON-escaped credentials after decoding, and nothing for the name of its field', () => {
        const decoded = parseDecodedJsonText(
            '{"message":"Bearer modem\\u005ftest\\u005fkey","field_modem_test_key":"named","nextPageToken":"abc","total_tokens":12,"items":[{"password":"value"}]}',
        );

        expect(redactDecodedJsonSecrets(decoded, ['modem_test_key'])).toEqual({
            message: 'Bearer [REDACTED]',
            'field_[REDACTED]': 'named',
            nextPageToken: 'abc',
            total_tokens: 12,
            items: [{ password: 'value' }],
        });
    });

    it('returns the same value when no secret occurs in it', () => {
        const decoded = parseDecodedJsonText('{"token":"abc","list":[1,null,true]}');

        expect(redactDecodedJsonSecrets(decoded, ['modem_test_key'])).toBe(decoded);
        expect(redactDecodedJsonSecrets(decoded, [''])).toBe(decoded);
    });

    it('ignores empty secret values instead of replacing every string boundary', () => {
        expect(redactKnownSecretText('safe', [''])).toBe('safe');
    });

    it.each([
        [['sk_', 'sk_PRIVATE'], 'sk_PRIVATE'],
        [['sk_PRIVATE', 'sk_'], 'sk_PRIVATE'],
        [['abc', 'cde'], 'abcde'],
        [['cde', 'abc'], 'abcde'],
    ])('redacts contained and partially overlapping secrets against the original text in either order', (secrets, value) => {
        expect(redactKnownSecretText(value, secrets)).toBe('[REDACTED]');
    });

    it('keeps every value of a wide and of a deep document while redacting it', () => {
        const wide = Array.from({ length: 50_000 }, (_, index) => ({ index }));
        let deep: DecodedJsonValue = 'known-secret';
        for (let depth = 0; depth < 100_000; depth += 1) deep = [deep];

        expect(redactDecodedJsonSecrets([...wide, 'known-secret'], ['known-secret'])).toEqual([...wide, '[REDACTED]']);
        let innermost: any = redactDecodedJsonSecrets(deep, ['known-secret']);
        for (let depth = 0; depth < 100_000; depth += 1) innermost = innermost[0];
        expect(innermost).toBe('[REDACTED]');
    });

    it('measures nesting without recursing', () => {
        const deep = parseDecodedJsonText(`${'['.repeat(100_000)}${']'.repeat(100_000)}`);

        expect(isJsonDeeperThan(deep, 100_000)).toBe(false);
        expect(isJsonDeeperThan(deep, 99_999)).toBe(true);
        expect(isJsonDeeperThan({ a: [{ b: 1 }] }, 3)).toBe(false);
        expect(isJsonDeeperThan({ a: [{ b: 1 }] }, 2)).toBe(true);
        expect(isJsonDeeperThan('text', 0)).toBe(false);
    });

    it('keeps redacted keys safely serializable when decoded names collide or use __proto__', () => {
        const decoded = parseDecodedJsonText('{"known-secret":"first","[REDACTED]":"last","__proto__":{"polluted":true}}');
        const redacted = redactDecodedJsonSecrets(decoded, ['known-secret']);

        expect(JSON.stringify(redacted)).toBe('{"[REDACTED]":"last","__proto__":{"polluted":true}}');
        expect(Object.prototype).not.toHaveProperty('polluted');
    });

    it('summarizes opaque bodies with a bounded media type and no parameters or body content', () => {
        const summary = summarizeOpaqueBody(
            new Headers({ 'Content-Type': 'Text/Plain; charset=utf-8; reflected=opaque-secret' }),
            'opaque secret',
            ['opaque-secret'],
        );

        expect(summary).toMatchObject({
            body_omitted: true,
            content_type: 'text/plain',
            byte_count: 13,
        });
        expect(summary.sha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(JSON.stringify(summary)).not.toContain('opaque secret');
    });

    it('omits invalid, oversized, and secret-reflecting response media types', () => {
        for (const contentType of ['text/known-secret', `text/${'a'.repeat(300)}`, 'text/plain\u001b[31m']) {
            const summary = summarizeOpaqueBody(new Headers({ 'Content-Type': contentType }), 'body', ['known-secret']);
            expect(summary).not.toHaveProperty('content_type');
            expect(JSON.stringify(summary)).not.toContain('known-secret');
        }
    });
});

describe('redacting a body as bytes', () => {
    const SECRET = 'modem_fake_secret';

    it('changes only the secret, whatever the other bytes are', () => {
        const body = Buffer.concat([Buffer.from([0xff, 0x00, 0x80]), Buffer.from(SECRET), Buffer.from([0xfe])]);

        expect(redactSecretBytes(body, [SECRET])).toEqual(
            Buffer.concat([Buffer.from([0xff, 0x00, 0x80]), Buffer.from('[REDACTED]'), Buffer.from([0xfe])]),
        );
        expect(redactSecretBytes(body, ['absent'])).toBe(body);
    });

    it('finds a secret as a JSON string spells it', () => {
        expect(Buffer.from(redactSecretBytes(Buffer.from(JSON.stringify({ a: 'x"y\\z' })), ['x"y\\z'])).toString()).toBe(
            '{"a":"[REDACTED]"}',
        );
    });

    const RESERVED = "a b/c+d=e'(f)*~g";
    it.each([
        ['encodeURIComponent', "a%20b%2Fc%2Bd%3De'(f)*~g"],
        ['a strict URI encoder', 'a%20b%2Fc%2Bd%3De%27%28f%29%2A~g'],
        ['a form encoder', 'a+b%2Fc%2Bd%3De%27%28f%29*%7Eg'],
        ['a form encoder writing lower-case hex', 'a+b%2fc%2bd%3de%27%28f%29*%7eg'],
    ])('finds a secret as %s spells it', (_name, spelling) => {
        expect(redactKnownSecretText(`?q=${spelling}&r=1`, [RESERVED])).toBe('?q=[REDACTED]&r=1');
        expect(Buffer.from(redactSecretBytes(Buffer.from(`?q=${spelling}&r=1`), [RESERVED])).toString()).toBe('?q=[REDACTED]&r=1');
    });

    it.each([1, 2, 3, 16, 100])('keeps UTF-16 text aligned around secrets split across chunks of %i bytes', (chunkSize) => {
        for (const encode of [(text: string) => Buffer.from(text, 'utf16le'), (text: string) => Buffer.from(text, 'utf16le').swap16()]) {
            const body = encode(`x${SECRET}${SECRET}é ${SECRET}y`);
            const redactor = createSecretByteRedactor(() => [SECRET]);
            const parts: Uint8Array[] = [];
            for (let start = 0; start < body.length; start += chunkSize) {
                parts.push(redactor.redact(body.subarray(start, start + chunkSize)));
            }
            parts.push(redactor.finish());

            expect(Buffer.concat(parts)).toEqual(encode('x[REDACTED][REDACTED]é [REDACTED]y'));
        }
    });

    it.each([1, 2, 7, 16, 17, 100])('finds a secret split across chunks of %i bytes and loses no other byte', (chunkSize) => {
        const body = Buffer.concat([
            Buffer.from(`${SECRET}modem_fake_`),
            Buffer.from([0x80, 0xff]),
            Buffer.from(`${SECRET}${SECRET}modem_fake_secre`),
        ]);
        const redactor = createSecretByteRedactor(() => [SECRET, 'fake']);
        const parts: Uint8Array[] = [];
        for (let start = 0; start < body.length; start += chunkSize) parts.push(redactor.redact(body.subarray(start, start + chunkSize)));
        parts.push(redactor.finish());

        expect(Buffer.concat(parts)).toEqual(Buffer.from(redactSecretBytes(body, [SECRET, 'fake'])));
        expect(Buffer.concat(parts).toString('latin1')).not.toContain('fake');
    });

    it('redacts overlapping secrets as one, leaving no fragment of either', () => {
        const redacted = redactKnownSecretText('x abcdef y', ['abcd', 'cdef']);

        expect(redacted).toBe('x [REDACTED] y');
    });
});
