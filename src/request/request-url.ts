import { CliExit } from '../core/cli-errors.ts';

/** A `.` or `..` path segment, however its dots are written: URL parsing resolves these away. */
const DOT_SEGMENT_PATTERN = /^(?:\.|%2e){1,2}$/iu;

/** Parses a query option at its first equals sign and requires the documented key=value form. */
function parseCliQueryEntry(entry: string): readonly [string, string] {
    const equalsIndex = entry.indexOf('=');
    if (equalsIndex === -1) throw new CliExit('Query entry must use the form "key=value"', 3);

    const key = entry.slice(0, equalsIndex).trim();
    const value = entry.slice(equalsIndex + 1);
    if (!key) throw new CliExit('Query entry must have a nonempty key', 3);
    return [key, value];
}

/** Resolves a command path beneath the configured API root without allowing prefix escape. */
export function resolveApiRequestUrl(baseUrl: URL, rawPath: string, queryEntries: readonly string[]): URL {
    const queryStart = rawPath.indexOf('?');
    const rawPathname = queryStart === -1 ? rawPath : rawPath.slice(0, queryStart);
    const rawQuery = queryStart === -1 ? '' : rawPath.slice(queryStart + 1);
    if (
        !rawPath ||
        rawPath.startsWith('//') ||
        rawPath.includes('\\') ||
        rawPath.includes('#') ||
        /^[a-z][a-z\d+.-]*:/iu.test(rawPathname)
    ) {
        throw new CliExit('Request path must be a relative path beneath the API root', 3);
    }

    if (/%(?![\da-f]{2})/iu.test(rawPathname)) {
        throw new CliExit('Request path contains invalid percent encoding; write a literal percent sign as %25', 3);
    }
    if (rawPathname.split('/').some((segment) => DOT_SEGMENT_PATTERN.test(segment))) {
        throw new CliExit('Request path cannot contain traversal or escape the API root', 3);
    }

    // `./` keeps a first segment that contains a colon from being read as a URL scheme.
    const requestUrl = new URL(`./${rawPathname.replace(/^\//u, '')}`, baseUrl);
    const basePath = baseUrl.pathname;
    if (requestUrl.origin !== baseUrl.origin || !requestUrl.pathname.startsWith(basePath)) {
        throw new CliExit('Request path escaped the configured API root', 3);
    }
    const appendedQuery = queryEntries.map((entry) => {
        const [key, value] = parseCliQueryEntry(entry);
        const encodedEntry = new URLSearchParams();
        encodedEntry.append(key, value);
        return encodedEntry.toString();
    });
    requestUrl.search = [rawQuery, ...appendedQuery].filter(Boolean).join('&');
    return requestUrl;
}
