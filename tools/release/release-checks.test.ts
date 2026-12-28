import { ReleaseRefusal, runRelease, type ReleaseCandidate, type ReleaseCommandResult } from './release-checks.ts';

const COMMIT = 'a'.repeat(40);
const PUBLISH = 'pnpm publish --access public';
const GATES = ['pnpm typecheck', 'pnpm lint:check', 'pnpm deadcode', 'pnpm test:coverage', 'pnpm test:e2e', 'node scripts/verify-pack.mjs'];
const CANDIDATE: ReleaseCandidate = {
    name: '@example/cli',
    version: '1.2.0',
    changelog: '# Changelog\n\n## Unreleased\n\n## 1.2.0 - 2030-01-02\n\n- Something new.\n\n## 1.1.0 - 2030-01-01\n\n- Older.\n',
};

/** Runs a release against scripted command results; a command without one succeeds as it would on a releasable tree. */
function release(options: {
    readonly arguments?: readonly string[];
    readonly results?: Readonly<Record<string, Partial<ReleaseCommandResult>>>;
    readonly candidate?: Partial<ReleaseCandidate>;
}) {
    const commands: string[] = [];
    const reported: string[] = [];
    const defaults: Readonly<Record<string, string>> = {
        'git rev-parse HEAD': `${COMMIT}\n`,
        'git rev-parse refs/remotes/origin/main': `${COMMIT}\n`,
        'npm view @example/cli versions --json': '["1.0.0","1.1.0"]\n',
    };
    let refusal: string | undefined;
    try {
        runRelease(options.arguments ?? [], {
            candidate: { ...CANDIDATE, ...options.candidate },
            run: (argv) => {
                const command = argv.join(' ');
                commands.push(command);
                return { status: 0, stdout: defaults[command] ?? '', ...options.results?.[command] };
            },
            report: (line) => reported.push(line),
        });
    } catch (error) {
        if (!(error instanceof ReleaseRefusal)) throw error;
        refusal = error.message;
    }
    return { commands, reported, refusal };
}

describe('release checks', () => {
    it('runs every gate in order and publishes last', () => {
        const { commands, refusal } = release({});

        expect(refusal).toBeUndefined();
        expect(commands.slice(-7)).toEqual([...GATES, PUBLISH]);
        const fetchIndex = commands.findIndex((command) => command.startsWith('git fetch'));
        expect(fetchIndex).toBeGreaterThanOrEqual(0);
        expect(fetchIndex).toBeLessThan(commands.indexOf('git rev-parse refs/remotes/origin/main'));
    });

    it('runs every check but does not publish with --dry-run', () => {
        const { commands, reported, refusal } = release({ arguments: ['--dry-run'] });

        expect(refusal).toBeUndefined();
        expect(commands.slice(-6)).toEqual(GATES);
        expect(commands).not.toContain(PUBLISH);
        expect(reported.at(-1)).toContain('nothing was published');
    });

    it.each(['--dryrun', '--dry-run=true', 'dry-run'])('refuses the argument %s before running anything', (argument) => {
        const { commands, refusal } = release({ arguments: [argument] });

        expect(refusal).toContain(argument);
        expect(commands).toEqual([]);
    });

    it.each([
        ['a modified or untracked file', { 'git status --porcelain': { stdout: '?? notes.txt\n' } }, 'working tree'],
        ['a commit that is not origin/main', { 'git rev-parse HEAD': { stdout: 'b'.repeat(40) } }, 'is not origin/main'],
        ['a fetch that failed', { 'git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main': { status: 128 } }, 'git fetch'],
        ['a published version', { 'npm view @example/cli versions --json': { stdout: '["1.1.0","1.2.0"]' } }, 'already on npm'],
        ['the only published version', { 'npm view @example/cli versions --json': { stdout: '"1.2.0"' } }, 'already on npm'],
        ['a registry that did not answer', { 'npm view @example/cli versions --json': { status: 1 } }, 'npm view'],
    ])('refuses %s before any gate', (_condition, results, message) => {
        const { commands, refusal } = release({ results });

        expect(refusal).toContain(message);
        expect(commands).not.toContain('pnpm typecheck');
        expect(commands).not.toContain(PUBLISH);
    });

    it.each([
        ['only an Unreleased section', '## Unreleased\n\n- Something new.\n', 'no "## 1.2.0'],
        ['a section without a date', '## 1.2.0\n\n- Something new.\n', 'no "## 1.2.0'],
        ['a section for a prerelease of the version', '## 1.2.0-beta.1 - 2030-01-02\n\n- Something new.\n', 'no "## 1.2.0'],
        ['an empty section', '## 1.2.0 - 2030-01-02\n\n## 1.1.0 - 2030-01-01\n\n- Older.\n', 'is empty'],
    ])('refuses a changelog with %s', (_condition, changelog, message) => {
        const { commands, refusal } = release({ candidate: { changelog } });

        expect(refusal).toContain(message);
        expect(commands).not.toContain(PUBLISH);
    });

    it.each(GATES)('stops at a failing `%s`', (gate) => {
        const { commands, refusal } = release({ results: { [gate]: { status: 1 } } });

        expect(refusal).toContain(gate);
        expect(commands.at(-1)).toBe(gate);
    });

    it('reports a publish that failed', () => {
        expect(release({ results: { [PUBLISH]: { status: 1 } } }).refusal).toContain('publish');
    });
});
