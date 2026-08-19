/** Options for rendering untrusted text without terminal control interpretation. */
export interface TerminalSafeTextOptions {
    /** Keep line feeds readable for multi-line response bodies; every other control remains visible. */
    readonly preserveLineFeeds?: boolean;
}

/** Renders untrusted control characters as visible Unicode escapes before writing to a human terminal. */
export function renderTerminalSafeText(value: string, options: TerminalSafeTextOptions = {}): string {
    let safeText = '';
    for (const character of value) {
        const codePoint = character.codePointAt(0);
        if (codePoint === undefined) continue;
        if (options.preserveLineFeeds && codePoint === 0x0a) {
            safeText += '\n';
            continue;
        }
        if (isTerminalControlCodePoint(codePoint)) {
            safeText += codePoint <= 0xffff ? `\\u${codePoint.toString(16).padStart(4, '0')}` : `\\u{${codePoint.toString(16)}}`;
            continue;
        }
        safeText += character;
    }
    return safeText;
}

/** Matches C0, DEL, and C1 controls interpreted by terminal emulators. */
function isTerminalControlCodePoint(codePoint: number): boolean {
    return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
}
