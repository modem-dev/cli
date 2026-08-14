import { decodeUtf8Prefix } from './utf8-prefix.ts';

describe('decodeUtf8Prefix', () => {
    it('preserves U+FEFF at the start of input', () => {
        const bytes = Buffer.from('\uFEFFvalue');

        expect(decodeUtf8Prefix(bytes, bytes.byteLength)).toEqual({ content: '\uFEFFvalue', byteCount: bytes.byteLength });
    });

    it('preserves U+FEFF when a continuation chunk starts at that code point', () => {
        const contents = Buffer.from(`prefix\uFEFFsuffix`);
        const chunk = contents.subarray(Buffer.byteLength('prefix'));

        expect(decodeUtf8Prefix(chunk, chunk.byteLength)).toEqual({ content: '\uFEFFsuffix', byteCount: chunk.byteLength });
    });
});
