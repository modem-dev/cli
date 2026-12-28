import type { CliIo } from './cli-io.ts';

/** A browser handler that has not returned this quickly is wedged; the printed URL covers the user. */
export const BROWSER_OPEN_TIMEOUT_MS = 5_000;

/** Opens a URL with the platform's default handler. Returns false when no handler is available. */
export async function openInBrowser(io: CliIo, url: string): Promise<boolean> {
    const opener =
        io.platform === 'darwin'
            ? { command: 'open', args: [url] }
            : io.platform === 'win32'
              ? { command: 'cmd', args: ['/c', 'start', '', url] }
              : { command: 'xdg-open', args: [url] };
    const result = await io.runCommand(opener.command, opener.args, { timeoutMs: BROWSER_OPEN_TIMEOUT_MS });
    return result.code === 0;
}

/**
 * True when a person is plausibly watching this terminal, so opening a browser on their machine helps.
 * An agent or CI run has no TTY on stderr; it relays the printed URL instead.
 */
export function canOpenBrowserForCaller(io: CliIo): boolean {
    return io.stderrIsTTY;
}
