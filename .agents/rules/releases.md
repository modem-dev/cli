# Releases

`RELEASE.md` is the procedure. What to know while making an ordinary change:

- Do not change `version` in `package.json` outside a release pull request.
- Add user-visible changes under `Unreleased` in `CHANGELOG.md` as you make them.
- Before 1.0, a breaking change bumps the minor version and everything else the patch.
- Published versions cannot be replaced. `pnpm verify:pack` is the last check before one; when you add a file users need at runtime, add it there too.
- `pnpm run release` checks the tree, the version, the changelog and every gate before it publishes. `--dry-run` stops before publishing.
- Agents do not publish.
