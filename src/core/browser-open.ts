import { isSafeEndpointUrl } from '../auth/cli-config.ts';
import type { CliIo } from './cli-io.ts';

/** A browser handler that has not returned this quickly is wedged; the printed URL covers the user. */
const BROWSER_OPEN_TIMEOUT_MS = 5_000;

/**
 * Opens a web page with the platform's default handler. Returns false when no handler is available, or when the
 * URL is not `https` (or `http` on a loopback host): a handler given any other scheme may start a program. On
 * Windows the URL goes to the handler directly, never through `cmd`, where the `&` in a query starts a command.
 */
export async function openInBrowser(io: CliIo, url: string): Promise<boolean> {
    const page = parseWebPageUrl(url);
    if (page === undefined) return false;
    const opener =
        io.platform === 'darwin'
            ? { command: 'open', args: [page] }
            : io.platform === 'win32'
              ? { command: 'rundll32', args: ['url.dll,FileProtocolHandler', page] }
              : { command: 'xdg-open', args: [page] };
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

/** The normalized URL when it is a web page safe to open, with nothing a handler could read as a second argument. */
function parseWebPageUrl(value: string): string | undefined {
    try {
        const url = new URL(value);
        return url.username === '' && url.password === '' && isSafeEndpointUrl(new URL(url.origin)) ? url.href : undefined;
    } catch {
        return undefined;
    }
}
