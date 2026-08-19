/** Reports whether an HTTP header field value excludes every C0 and DEL control character. */
export function isValidHttpHeaderValue(value: string): boolean {
    for (const character of value) {
        const codePoint = character.codePointAt(0);
        if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) return false;
    }
    return true;
}
