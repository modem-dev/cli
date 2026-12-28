# Guidelines

The patterns you leave here will be copied. Prefer deleting code to adding it.

- Read a file's callers and the nearest similar code before adding a helper. Do not add a second way to do something.
- If two patterns disagree, follow the more local and better tested one and mention the conflict. Do not invent a third.
- If a workaround needs a paragraph to justify it, fix the code it works around.
- Never report success for work that was skipped, partial or unverified, in code or in a summary.

## Style

- Oxfmt owns formatting. Files are kebab-case.
- JSON fields the CLI writes are `snake_case`; code is `camelCase`.
- Comment what the code cannot say: a contract, a constraint, a reason. Do not restate the name or narrate the change.
- Comments and docs describe the code as it is now. No ticket numbers, no plans, no links to documents that can be deleted.

## Types

- No `any` and no `!`. Decode outside data (HTTP bodies, files, child-process output) with a zod schema where it enters, then pass the typed value on.
- `unknown` is not a parameter or return type. The exception is a parameter named `cause`.
- No runtime `typeof` checks and no dictionaries of `unknown`: both mean a value was not decoded.
- A type assertion needs a `// SAFETY:` comment stating the fact that makes it true. `as const` does not.
- `switch` over a union handles every member.

Tests and test support may read parsed JSON as `any`. The overrides are in `.oxlintrc.jsonc`.

## Errors

- Fail with `CliExit(message, exitCode, details)` and a stable `code` from the `CLI_*` namespace. Anything else thrown reaches the user as `CLI_UNEXPECTED_FAILURE`.
- Say what to run next in `nextStep` when one command repairs the failure.
- Set `retryable: true` only when the identical command could succeed later.
- An empty `catch` says in a comment why the failure does not matter.

## The IO boundary

- Commands reach the outside world through what they are given: `CliIo` (environment, files, terminal, child processes), `fetchImplementation`, and `clock`. This is what lets tests run the whole CLI in-process.
- `src/output/cli-output.ts` implements `CliIo` for the real process and is the only shipped file that reads `process.env`. `src/index.ts` alone sets the exit code.
- Never call `console.*` or `process.exit`. Write results through `src/output/`, and progress with `io.writeStderr`.
- Await every promise. The exceptions are onboarding telemetry events, which queue themselves and are flushed before exit.

## Lint

- Fix the code, not the rule. A disable comment covers one line and gives its reason; an unused one fails the lint.
- An existing disable or override is not a precedent.
- `tools/oxlint/anti-slop/` holds this repository's own rules. A change to one needs a valid and an invalid case in `rules.test.ts`.

## Dependencies

- Each runtime dependency is installed on users' machines. Prefer Node's standard library.
- Pin exact versions: users install without this lockfile, so a range would give them code nobody tested here.
- `minimumReleaseAge` refuses a version less than 7 days old. Wait; do not add an exclusion.
- Version bumps are made by hand. Dependabot opens npm pull requests for security updates only.
- `pnpm audit --prod` must be clean before a release.
- `pnpm deadcode` must pass: remove what your change stops using.
