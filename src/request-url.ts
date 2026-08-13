import { CliExit } from './cli-errors.ts';

/** Parses a query option at its first equals sign and requires the documented key=value form. */
export function parseCliQueryEntry(entry: string): readonly [string, string] {
    const equalsIndex = entry.indexOf('=');
    if (equalsIndex === -1) throw new CliExit('Query entry must use the form "key=value"', 3);

    const key = entry.slice(0, equalsIndex).trim();
    const value = entry.slice(equalsIndex + 1);
    if (!key) throw new CliExit('Query entry must have a nonempty key', 3);
    return [key, value];
}

/** Resolves a command path beneath the configured API root without allowing prefix escape. */
export function resolveApiRequestUrl(baseUrl: URL, rawPath: string, queryEntries: readonly string[]): URL {
    if (!rawPath || rawPath.startsWith('//') || rawPath.includes('\\') || rawPath.includes('#') || /^[a-z][a-z\d+.-]*:/iu.test(rawPath)) {
        throw new CliExit('Request path must be a relative path beneath the API root', 3);
    }

    let decodedPath = rawPath;
    while (decodedPath.includes('%')) {
        try {
            const next = decodeURIComponent(decodedPath);
            if (next === decodedPath) break;
            decodedPath = next;
        } catch {
            throw new CliExit('Request path contains invalid percent encoding', 3);
        }
    }
    const decodedPathname = decodedPath.split('?', 1)[0] ?? '';
    if (
        decodedPathname.startsWith('//') ||
        decodedPathname.includes('\\') ||
        decodedPathname.split('/').some((segment) => segment === '..' || segment === '.')
    ) {
        throw new CliExit('Request path cannot contain traversal or escape the API root', 3);
    }

    const requestUrl = new URL(rawPath.replace(/^\/+/u, ''), baseUrl);
    const basePath = baseUrl.pathname;
    if (requestUrl.origin !== baseUrl.origin || !requestUrl.pathname.startsWith(basePath)) {
        throw new CliExit('Request path escaped the configured API root', 3);
    }
    for (const entry of queryEntries) {
        const [key, value] = parseCliQueryEntry(entry);
        requestUrl.searchParams.append(key, value);
    }
    return requestUrl;
}
