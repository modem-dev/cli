# Releasing

How a merged commit on `main` becomes a published version of `@modem-dev/cli`.

## When

Release when the CLI's own behavior changes, and when the API changes in a way users should reach through a
command. Commands are built from the committed [openapi/openapi.json](openapi/openapi.json), which is inlined into
the executable, so an API change needs two steps:

1. Run `pnpm openapi:refresh`, then `pnpm test`, and review the diff in a pull request. The script downloads the
   public specification and refuses one the CLI cannot use. If it names an operation with no command, give it one in
   `src/agent/openapi-command-catalog.ts`. Read every description for internal details: they ship to users.
2. Release the CLI.

An installed CLI keeps sending requests for the operations it was built with, so the API must keep serving them.

## 1. Prepare the release pull request

- Set `version` in [package.json](package.json). It is the only place the version is written.
- In [CHANGELOG.md](CHANGELOG.md), rename the `Unreleased` heading to `## <version> - YYYY-MM-DD`.
- Use the commit message `chore(release): prepare stable <version>`.

Before 1.0, a breaking change bumps the minor version and everything else the patch. A change is breaking when it
removes or renames a command, option, error code, result field or environment variable, changes an exit code or a
default, or reads a credential from somewhere else. Each one needs a migration note in the changelog.

Before a release that changes `mcp install`, run `pnpm test:hosts` on a machine that has `cursor-agent`. CI runs it
for `claude` and `codex` only.

## 2. Merge when CI is green

[CI](.github/workflows/ci.yml) runs the same checks as the release script. It never publishes.

## 3. Publish

Publishing is manual and needs an npm account with publish rights on the `@modem-dev` scope.

```bash
git checkout main && git pull
pnpm install --frozen-lockfile
pnpm run release --dry-run    # every check, then stop
pnpm run release              # every check, then publish
```

[scripts/release.mjs](scripts/release.mjs) refuses to publish unless:

- the working tree is clean, with no untracked files
- `HEAD` is `origin/main`, after a fetch
- the version is not on npm
- `CHANGELOG.md` has a dated section for the version, with something in it
- `typecheck`, `lint:check`, `deadcode`, `test:coverage`, `test:e2e` and `verify-pack` pass

It then runs `pnpm publish --access public`, which builds the executable again from the same tree.

## 4. Confirm

```bash
npm view @modem-dev/cli version
npx -y @modem-dev/cli@latest --version
```

## What `verify:pack` proves

[scripts/verify-pack.mjs](scripts/verify-pack.mjs) runs `npm pack` and checks the tarball:

- The manifest still has `bin.modem` and the MIT license, and no `workspace:` or `catalog:` dependency.
- It contains `LICENSE`, `dist/modem.js`, the skill and its references, and nothing unexpected. The executable
  contains no test code.
- It installs into an empty project with production dependencies only, and runs there without a network: the version,
  one command for every operation in the specification, the skill, the agent guide, and `modem status` on a fresh
  machine.

`pnpm publish` packs the tarball itself. Its files are the same, but its `package.json` can differ in formatting and
normalized fields from the one `npm pack` wrote.

## Known gaps

- Releases are not tagged in git.
- Publishing uses the releaser's own npm credentials. There is no automated or provenance-attested publish.
