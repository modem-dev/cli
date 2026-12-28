import { decodeUtf8Prefix } from './utf8-prefix.ts';

describe('decodeUtf8Prefix', () => {
    it('preserves U+FEFF at the start of input', () => {
        const bytes = Buffer.from('\uFEFFvalue');

        expect(decodeUtf8Prefix(bytes, bytes.byteLength)).toEqual({ content: '\uFEFFvalue', byteCount: bytes.byteLength });
    });

    it('backs up to the previous complete code point at a truncation boundary', () => {
        const bytes = Buffer.from('a🙂b');
        const incompleteEmojiBoundary = Buffer.byteLength('a🙂') - 1;

        expect(decodeUtf8Prefix(bytes, incompleteEmojiBoundary)).toEqual({ content: 'a', byteCount: 1 });
    });
});

it('gives nothing rather than replacement characters for bytes that are not UTF-8', () => {
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0xff, 0xff, 0xff, 0xff, 0xff]), 6)).toBeUndefined();
});
