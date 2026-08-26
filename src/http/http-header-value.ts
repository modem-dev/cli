/** Reports whether a value fits the control-free ByteString required by HTTP Headers. */
export function isValidHttpHeaderValue(value: string): boolean {
    for (const character of value) {
        const codePoint = character.codePointAt(0);
        if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f || codePoint > 0xff)) return false;
    }
    return true;
}
