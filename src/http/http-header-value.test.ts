import { isValidHttpHeaderValue } from './http-header-value.ts';

describe('isValidHttpHeaderValue', () => {
    it('rejects every C0 control character and DEL', () => {
        for (let codePoint = 0; codePoint <= 0x1f; codePoint += 1) {
            expect(isValidHttpHeaderValue(`before${String.fromCodePoint(codePoint)}after`)).toBe(false);
        }
        expect(isValidHttpHeaderValue(`before${String.fromCodePoint(0x7f)}after`)).toBe(false);
    });

    it('accepts visible Latin-1 field values and rejects characters outside ByteString', () => {
        expect(isValidHttpHeaderValue('Bearer modem_key-123')).toBe(true);
        expect(isValidHttpHeaderValue(' café ')).toBe(true);
        expect(isValidHttpHeaderValue('emoji-💥')).toBe(false);
    });
});
