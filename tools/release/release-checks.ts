/** How one command ended; `stdout` is empty when its output was shown instead of captured. */
export interface ReleaseCommandResult {
    readonly status: number;
    readonly stdout: string;
}

/** Runs one command to its end. With `show`, its output goes to the terminal and is not captured. */
export type ReleaseCommandRunner = (argv: readonly string[], options?: { readonly show?: boolean }) => ReleaseCommandResult;

/** What is about to be released, as the working tree describes it. */
export interface ReleaseCandidate {
    readonly name: string;
    readonly version: string;
    /** The text of CHANGELOG.md. */
    readonly changelog: string;
}

/** Everything a release needs from its surroundings, so the rules can be tested without npm or a git remote. */
export interface ReleaseEnvironment {
    readonly candidate: ReleaseCandidate;
    readonly run: ReleaseCommandRunner;
    readonly report: (line: string) => void;
}

/** A condition that stops a release, worded for the person running it. */
export class ReleaseRefusal extends Error {
    override readonly name = 'ReleaseRefusal';
}

/** The checks a commit passes in CI, run again on the tree that is about to be published. */
const RELEASE_GATES: readonly (readonly string[])[] = [
    ['pnpm', 'typecheck'],
    ['pnpm', 'lint:check'],
    ['pnpm', 'deadcode'],
    ['pnpm', 'test:coverage'],
    ['pnpm', 'test:e2e'],
    ['node', 'scripts/verify-pack.mjs'],
];

const PUBLISH_ARGV: readonly string[] = ['pnpm', 'publish', '--access', 'public'];

/**
 * Runs every release check and then publishes, or stops before publishing with `--dry-run`.
 *
 * The checks that take seconds come first. The first one that does not hold throws {@link ReleaseRefusal}, and
 * nothing after it runs.
 */
export function runRelease(arguments_: readonly string[], environment: ReleaseEnvironment): void {
    const unknown = arguments_.find((argument) => argument !== '--dry-run');
    // A misspelled `--dry-run` must not publish.
    if (unknown !== undefined) throw new ReleaseRefusal(`unknown argument ${unknown}; the only one is --dry-run`);

    const { candidate, run, report } = environment;
    const label = `${candidate.name}@${candidate.version}`;
    assertCleanTree(run);
    assertReleasedCommit(run);
    assertUnpublishedVersion(candidate, run);
    assertChangelogSection(candidate);
    report(`${label}: clean tree at origin/main, version not on npm, changelog section present`);

    for (const gate of RELEASE_GATES) {
        report(`$ ${gate.join(' ')}`);
        if (run(gate, { show: true }).status !== 0) throw new ReleaseRefusal(`\`${gate.join(' ')}\` failed`);
    }

    if (arguments_.includes('--dry-run')) {
        report(`${label}: every check passed; dry run, nothing was published`);
        return;
    }
    report(`$ ${PUBLISH_ARGV.join(' ')}`);
    if (run(PUBLISH_ARGV, { show: true }).status !== 0) throw new ReleaseRefusal(`\`${PUBLISH_ARGV.join(' ')}\` failed`);
}

function assertCleanTree(run: ReleaseCommandRunner): void {
    if (capture(run, ['git', 'status', '--porcelain']) !== '') {
        throw new ReleaseRefusal('the working tree has uncommitted or untracked files');
    }
}

function assertReleasedCommit(run: ReleaseCommandRunner): void {
    capture(run, ['git', 'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    const head = capture(run, ['git', 'rev-parse', 'HEAD']);
    const main = capture(run, ['git', 'rev-parse', 'refs/remotes/origin/main']);
    if (head !== main) throw new ReleaseRefusal(`HEAD (${head}) is not origin/main (${main})`);
}

function assertUnpublishedVersion({ name, version }: ReleaseCandidate, run: ReleaseCommandRunner): void {
    // npm prints a bare string instead of a list when exactly one version exists.
    const published: unknown = JSON.parse(capture(run, ['npm', 'view', name, 'versions', '--json']));
    if ([published].flat().includes(version)) throw new ReleaseRefusal(`${name}@${version} is already on npm`);
}

function assertChangelogSection({ version, changelog }: ReleaseCandidate): void {
    const lines = changelog.split(/\r?\n/u);
    const start = lines.findIndex(
        (line) => line.startsWith(`## ${version} `) && /^ - \d{4}-\d{2}-\d{2}$/u.test(line.slice(3 + version.length)),
    );
    if (start === -1) throw new ReleaseRefusal(`CHANGELOG.md has no "## ${version} - YYYY-MM-DD" section`);
    const following = lines.slice(start + 1);
    const end = following.findIndex((line) => line.startsWith('## '));
    const section = end === -1 ? following : following.slice(0, end);
    if (section.join('').trim() === '') throw new ReleaseRefusal(`the ${version} section of CHANGELOG.md is empty`);
}

/** Runs a command whose output is the answer; one that fails leaves the question open, which refuses the release. */
function capture(run: ReleaseCommandRunner, argv: readonly string[]): string {
    const { status, stdout } = run(argv);
    if (status !== 0) throw new ReleaseRefusal(`\`${argv.join(' ')}\` failed`);
    return stdout.trim();
}
