import {
    createDecodedJsonRedactionResult,
    decodedJsonContainsKnownSecret,
    jsonEscapedTextContainsKnownSecret,
    percentEncodedTextContainsKnownSecret,
    parseDecodedJsonText,
    redactDecodedJsonSecrets,
    redactKnownSecretText,
    summarizeOpaqueBody,
    type DecodedJsonValue,
} from './secret-redaction.ts';

describe('decoded secret redaction', () => {
    it('finds known secrets after JSON escape sequences have been decoded', () => {
        const secret = 'quoted-"and\\escaped';
        const decoded = parseDecodedJsonText(JSON.stringify({ message: `Rejected ${secret}` }));

        expect(decodedJsonContainsKnownSecret(decoded, [secret])).toBe(true);
    });

    it('distinguishes an escaped secret in malformed JSON from an innocent backslash', () => {
        expect(jsonEscapedTextContainsKnownSecret('{"message":"\\u0073\\u0065\\u0063\\u0072\\u0065\\u0074"', ['secret'])).toBe(true);
        expect(jsonEscapedTextContainsKnownSecret('{"path":"C:\\temp"', ['secret'])).toBe(false);
    });

    it('finds a known secret after mixed percent escapes are decoded', () => {
        expect(percentEncodedTextContainsKnownSecret('Rejected abc%2Fdef-secret', ['abc/def-secret'])).toBe(true);
        expect(percentEncodedTextContainsKnownSecret('Progress 50%', ['secret'])).toBe(false);
    });

    it('redacts JSON-escaped credentials after decoding and credential-shaped fields recursively', () => {
        const decoded = parseDecodedJsonText(
            '{"message":"Bearer modem\\u005ftest\\u005fkey","field_modem_test_key":"named secret","nested":{"password":"unknown"},"items":[{"token":"value"}]}',
        );

        expect(redactDecodedJsonSecrets(decoded, ['modem_test_key'])).toEqual({
            message: 'Bearer [REDACTED]',
            'field_[REDACTED]': 'named secret',
            nested: { password: '[REDACTED]' },
            items: [{ token: '[REDACTED]' }],
        });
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

    it('safely truncates roughly 2,000 nesting levels without retaining secrets', () => {
        let deeplyNested: DecodedJsonValue = { message: 'known-secret' };
        for (let depth = 0; depth < 2_000; depth += 1) deeplyNested = { nested: deeplyNested };

        const redacted = redactDecodedJsonSecrets({ password: 'field-secret', deeplyNested }, ['known-secret']);
        const serialized = JSON.stringify(redacted);

        expect(serialized).toContain('"password":"[REDACTED]"');
        expect(serialized).toContain('[TRUNCATED]');
        expect(serialized).not.toContain('field-secret');
        expect(serialized).not.toContain('known-secret');
    });

    it('replaces a node-exhausting subtree instead of retaining its contents', () => {
        const veryWide = Object.fromEntries(
            Array.from({ length: 10_000 }, (_, index) => [`field_${index}`, index === 9_999 ? 'known-secret' : index]),
        );

        const redacted = redactDecodedJsonSecrets({ credential: 'field-secret', veryWide }, ['known-secret']);
        const serialized = JSON.stringify(redacted);

        expect(redacted).toEqual({ credential: '[REDACTED]', veryWide: '[TRUNCATED]' });
        expect(serialized).not.toContain('field-secret');
        expect(serialized).not.toContain('known-secret');
    });

    it('reports whether a source subtree was truncated without changing exact in-budget results', () => {
        expect(createDecodedJsonRedactionResult({ name: 'safe' }, [])).toEqual({
            redactedValue: { name: 'safe' },
            wasTruncated: false,
        });

        const nodeExhaustingValue = Array.from({ length: 10_000 }, (_, index) => ({ index }));
        const result = createDecodedJsonRedactionResult(nodeExhaustingValue, []);

        expect(result.wasTruncated).toBe(true);
        expect(JSON.stringify(result.redactedValue)).toContain('[TRUNCATED]');
    });

    it('retains only a bounded sentinel for very wide compact objects and arrays', () => {
        const propertyCount = 50_000;
        const compactObject = parseDecodedJsonText(
            `{${Array.from({ length: propertyCount }, (_, index) => `"field_${index}":${index}`).join(',')}}`,
        );
        const compactArray = parseDecodedJsonText(`[${'0,'.repeat(propertyCount - 1)}0]`);

        for (const decoded of [compactObject, compactArray]) {
            const result = createDecodedJsonRedactionResult(decoded, []);
            const serialized = JSON.stringify(result.redactedValue);

            expect(result.wasTruncated).toBe(true);
            expect(result.redactedValue).toBe('[TRUNCATED]');
            expect(Buffer.byteLength(serialized)).toBeLessThan(32);
        }
    });

    it('keeps redacted keys safely serializable when decoded names collide or use __proto__', () => {
        const decoded = parseDecodedJsonText('{"known-secret":"first","[REDACTED]":"last","__proto__":{"polluted":true}}');
        const result = createDecodedJsonRedactionResult(decoded, ['known-secret']);

        expect(JSON.stringify(result.redactedValue)).toBe('{"[REDACTED]":"last","__proto__":{"polluted":true}}');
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
