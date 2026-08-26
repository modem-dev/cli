import { applyApiIdempotencyKey } from './idempotency-key.ts';

describe('applyApiIdempotencyKey', () => {
    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('adds a UUID to %s by default', (method) => {
        const headers = new Headers();
        applyApiIdempotencyKey(headers, method, undefined, true);
        expect(headers.get('Idempotency-Key')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    });

    it.each(['GET', 'HEAD'])('does not add an automatic idempotency key to %s', (method) => {
        const headers = new Headers();
        applyApiIdempotencyKey(headers, method, undefined, true);
        expect(headers.has('Idempotency-Key')).toBe(false);
    });

    it.each(['GET', 'HEAD'])('rejects explicit idempotency controls on %s', (method) => {
        expect(() => applyApiIdempotencyKey(new Headers(), method, 'explicit', true)).toThrow(
            'Idempotency controls are available only for write methods',
        );
        expect(() => applyApiIdempotencyKey(new Headers(), method, undefined, false)).toThrow(
            'Idempotency controls are available only for write methods',
        );
    });

    it('uses an explicit key and supports suppression', () => {
        const explicitHeaders = new Headers();
        applyApiIdempotencyKey(explicitHeaders, 'POST', 'explicit', true);
        expect(explicitHeaders.get('Idempotency-Key')).toBe('explicit');

        const disabledHeaders = new Headers();
        applyApiIdempotencyKey(disabledHeaders, 'POST', undefined, false);
        expect(disabledHeaders.has('Idempotency-Key')).toBe(false);
    });

    it('rejects invalid explicit keys and the disable conflict', () => {
        const validationMessage = 'Idempotency key must be nonblank, contain only valid HTTP header bytes, and be at most 255 characters';
        expect(() => applyApiIdempotencyKey(new Headers(), 'POST', ' ', true)).toThrow(validationMessage);
        expect(() => applyApiIdempotencyKey(new Headers(), 'POST', 'x'.repeat(256), true)).toThrow(validationMessage);
        expect(() => applyApiIdempotencyKey(new Headers(), 'POST', 'line\nbreak', true)).toThrow(validationMessage);
        expect(() => applyApiIdempotencyKey(new Headers(), 'POST', 'delete\u007fme', true)).toThrow(validationMessage);
        expect(() => applyApiIdempotencyKey(new Headers(), 'POST', 'emoji-💥', true)).toThrow(validationMessage);
        expect(() => applyApiIdempotencyKey(new Headers(), 'POST', 'key', false)).toThrow(
            '--idempotency-key cannot be combined with --no-idempotency',
        );
    });
});
