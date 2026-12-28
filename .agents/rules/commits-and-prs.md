# Commits and pull requests

## Commits

- Conventional Commits: `type(scope): subject`. Types in use: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `ci`.
- Add `!` when the change breaks the [CLI contract](cli-contract.md).
- The subject says what changed, in the imperative, in under 80 characters. The body says why, when the subject does not.
- One logical change per commit, and each commit passes the checks.
- Commit only what belongs to the change. Never commit or push unless asked, and never push to `main`.

## Pull requests

- Keep them small. Split a refactor from the behavior change it enables.
- Fill in the template:
    - **Summary**: what was wrong or missing, and what a user or script will notice now.
    - **Contract**: each command, option, code, field or variable added, changed or removed, or "none".
    - **Verification**: what you ran and saw, including the CLI's own output for a behavior change. Say what you did not verify.
- Keep the description true to the diff as it changes.
- Merge when CI is green. Fix a flaky check; do not rerun it until it passes.
