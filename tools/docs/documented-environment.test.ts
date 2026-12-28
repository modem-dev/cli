import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const TEST_SUPPORT = /\.test\.ts$|(?:^|\/)test-[^/]+\.ts$|^(?:testing|e2e|hosts)\//u;

/** Reads that go through a loop variable, and the constant holding the names it runs over. */
const NAME_LISTS: ReadonlyMap<string, string> = new Map([
    ['core/agent-environment.ts', 'AGENT_ENVIRONMENT_MARKERS'],
    ['output/jq-output.ts', 'JQ_ENVIRONMENT_VARIABLE_NAMES'],
]);

const sources = new Map(
    readdirSync(path.join(repositoryRoot, 'src'), { recursive: true, encoding: 'utf8' })
        .map((file) => file.replaceAll(path.sep, '/'))
        .filter((file) => file.endsWith('.ts') && !TEST_SUPPORT.test(file))
        .map((file) => [file, readFileSync(path.join(repositoryRoot, 'src', file), 'utf8')]),
);
const allSource = [...sources.values()].join('\n');

/** The variable names one `env[index]` read can use. */
function resolveIndexedNames(file: string, index: string): readonly string[] {
    const constant = new RegExp(String.raw`const ${index} = '([A-Z][A-Z0-9_]*)'`, 'u').exec(allSource)?.[1];
    if (constant !== undefined) return [constant];
    const list = NAME_LISTS.get(file);
    const listSource =
        list === undefined
            ? undefined
            : new RegExp(String.raw`const ${list}\b[^=]*= (\[[\s\S]*?\])(?: as const)?;`, 'u').exec(allSource)?.[1];
    if (listSource === undefined) {
        throw new Error(`src/${file} reads env[${index}]; name the variable in a string constant, or add its list to NAME_LISTS`);
    }
    return Array.from(listSource.matchAll(/'([A-Z][A-Z0-9_]*)'/gu), (match) => match[1] ?? '');
}

/** Every environment variable name shipped code reads, whether as `env.NAME` or `env[NAME_CONSTANT]`. */
function collectEnvironmentVariableNames(): ReadonlySet<string> {
    const names = new Set<string>();
    for (const [file, source] of sources) {
        for (const match of source.matchAll(/\benv\??\.([A-Z][A-Z0-9_]*)/gu)) names.add(match[1] ?? '');
        for (const match of source.matchAll(/(?:\benv|[eE]nvironment)(?:\?\.)?\[(\w+)\]/gu)) {
            for (const name of resolveIndexedNames(file, match[1] ?? '')) names.add(name);
        }
    }
    return names;
}

describe('environment variables in README.md', () => {
    const readme = readFileSync(path.join(repositoryRoot, 'README.md'), 'utf8');
    const readNames = collectEnvironmentVariableNames();

    it('documents every variable the CLI reads', () => {
        // Guards the scan itself: one name from each way of reading a variable.
        expect([...readNames]).toEqual(expect.arrayContaining(['MODEM_API_URL', 'MODEM_API_KEY', 'CLAUDECODE', 'LC_ALL']));
        expect([...readNames].filter((name) => !readme.includes(`\`${name}\``))).toEqual([]);
    });

    it('documents no MODEM_ variable the CLI does not read', () => {
        const documented = new Set(Array.from(readme.matchAll(/\bMODEM_[A-Z_]+\b/gu), ([name]) => name));
        expect([...documented].filter((name) => !readNames.has(name))).toEqual([]);
    });
});
