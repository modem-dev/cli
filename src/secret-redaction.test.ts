import { redactDecodedJsonSecrets, redactKnownSecretText, summarizeOpaqueBody } from './secret-redaction.ts';

describe('decoded secret redaction', () => {
    it('redacts JSON-escaped credentials after decoding and credential-shaped fields recursively', () => {
        const decoded = JSON.parse(
            '{"message":"Bearer modem\\u005ftest\\u005fkey","nested":{"password":"unknown"},"items":[{"token":"value"}]}',
        );

        expect(redactDecodedJsonSecrets(decoded, ['modem_test_key'])).toEqual({
            message: 'Bearer [REDACTED]',
            nested: { password: '[REDACTED]' },
            items: [{ token: '[REDACTED]' }],
        });
    });

    it('ignores empty secret values instead of replacing every string boundary', () => {
        expect(redactKnownSecretText('safe', [''])).toBe('safe');
    });

    it('summarizes opaque bodies by bytes and digest without retaining their content', () => {
        const summary = summarizeOpaqueBody(new Headers({ 'Content-Type': 'text/plain; charset=utf-8' }), 'opaque secret');

        expect(summary).toMatchObject({
            body_omitted: true,
            content_type: 'text/plain; charset=utf-8',
            byte_count: 13,
        });
        expect(summary.sha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(JSON.stringify(summary)).not.toContain('opaque secret');
    });
});
