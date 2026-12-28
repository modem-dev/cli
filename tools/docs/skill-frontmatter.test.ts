import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Every bundled skill has frontmatter any YAML parser reads the same way.
 *
 * A coding agent that cannot parse the frontmatter ignores the skill without saying so. No YAML parser is a
 * dependency, so this accepts one narrow shape that is valid YAML: `key: value` lines, where the value is a
 * quoted string or plain text with nothing YAML would interpret.
 */

const SKILLS_ROOT = path.resolve(import.meta.dirname, '../../skills');
const FRONTMATTER_PATTERN = /^---\n(?<body>[\s\S]*?)\n---\n/u;
const DOUBLE_QUOTED_VALUE_PATTERN = /^"(?:[^"\\]|\\["\\])*"$/u;
/** What `pnpm format` writes: a single quote inside the value is doubled. */
const SINGLE_QUOTED_VALUE_PATTERN = /^'(?:[^']|'')*'$/u;
const PLAIN_VALUE_PATTERN = /^[A-Za-z0-9](?:(?!: | #).)*[^\s:]$/u;

/** Reads the frontmatter fields of one skill, or says what is wrong with the first line that is not acceptable. */
function parseFrontmatter(document: string): ReadonlyMap<string, string> {
    const body = FRONTMATTER_PATTERN.exec(document)?.groups?.body;
    if (body === undefined) throw new Error('the document does not start with a frontmatter block');
    const fields = new Map<string, string>();
    for (const line of body.split('\n')) {
        const match = /^(?<key>[a-z][a-z-]*): (?<value>.+)$/u.exec(line)?.groups;
        const { key, value } = match ?? {};
        if (key === undefined || value === undefined) throw new Error(`not a "key: value" line: ${line}`);
        if (fields.has(key)) throw new Error(`repeated key: ${key}`);
        if (DOUBLE_QUOTED_VALUE_PATTERN.test(value)) fields.set(key, value.slice(1, -1).replaceAll(/\\(["\\])/gu, '$1'));
        else if (SINGLE_QUOTED_VALUE_PATTERN.test(value)) fields.set(key, value.slice(1, -1).replaceAll("''", "'"));
        else if (PLAIN_VALUE_PATTERN.test(value)) fields.set(key, value);
        else throw new Error(`the value of ${key} must be quoted`);
    }
    return fields;
}

const skillPaths = readdirSync(SKILLS_ROOT, { recursive: true, encoding: 'utf8' }).filter((file) => path.basename(file) === 'SKILL.md');

describe('skill frontmatter', () => {
    it('finds the bundled skill', () => {
        expect(skillPaths).toContain(path.join('modem-cli', 'SKILL.md'));
    });

    it.each(skillPaths)('is valid in %s', (skillPath) => {
        const fields = parseFrontmatter(readFileSync(path.join(SKILLS_ROOT, skillPath), 'utf8'));

        expect(fields.get('name')).toBe(path.basename(path.dirname(skillPath)));
        expect(fields.get('description')?.length).toBeGreaterThan(0);
        // The limit coding agents put on a skill description.
        expect(fields.get('description')?.length).toBeLessThanOrEqual(1024);
    });

    it.each([
        ['an unquoted value holding a colon', 'description: Use the CLI: ask questions'],
        ['an unquoted value holding a comment', 'description: Use the CLI #1'],
        ['an unquoted value YAML would interpret', 'description: [a, b]'],
        ['a double quote that ends early', 'description: "Use "modem" here"'],
        ['a single quote that ends early', "description: 'Use the agent's CLI'"],
        ['a line that is not a field', '  folded text'],
    ])('rejects %s', (_problem, line) => {
        expect(() => parseFrontmatter(`---\nname: example\n${line}\n---\n`)).toThrow(/quoted|key: value/u);
    });
});
