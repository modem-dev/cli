# Release flow

This document describes how a release of `@modem-dev/cli` gets from a merged
commit on `main` to a published package on the npm registry.

## When a release is needed

A release is needed when the CLI's own behavior changes (the envelope protocol,
auth, error codes, the bundled agent skill, the build itself), and when the API
changes in a way users should reach through generated commands. The commands are
built from the committed [openapi/openapi.json](openapi/openapi.json), which is
inlined into the executable, so a new API resource or parameter needs two steps:

1. **Refresh the spec.** Run `pnpm openapi:refresh`, then `pnpm test`, and
   review the diff in a PR. The script downloads
   `https://api.modem.dev/v1/openapi.json`, checks that the CLI can build its
   commands from it, and writes it in the repository's formatting. If it names
   an operation with no command, the tests fail until the CLI gives that
   operation one, for example by renaming it in the command overlay in
   `src/agent/openapi-command-catalog.ts`. Check every description for private
   implementation or rollout details before committing.
2. **Release the CLI**, as below.

An API deploy by itself never changes an installed CLI. Until a release carries
a new endpoint, users reach it with `modem api`. The reverse also holds: an
installed CLI keeps sending requests for the operations it was built with, so
the API must keep serving them.

## What a release contains

- **One version.** The version lives in one place: the `version` field of
  [package.json](package.json). The packed executable must report the same
  value from `modem --version`; `verify:pack` checks this.
- **One executable.** `prepack` runs
  [scripts/build-package.mjs](scripts/build-package.mjs), which bundles
  `src/index.ts` and the committed OpenAPI spec with esbuild into
  `dist/modem.js` — ESM, Node 24 target, dependencies external, shebang added, mode `0755`. Every pack rebuilds it;
  a stale `dist` cannot be published.
- **Two shipped directories.** The `files` list in `package.json` ships `dist`,
  `skills` and `CHANGELOG.md`. `openapi/` is not listed: the spec ships inside
  `dist/modem.js`.
- **Concrete registry versions.** Dependencies use exact registry specifiers,
  never `workspace:` or `catalog:` protocols, so either pnpm or npm can
  publish the package without package-manager-specific rewriting.
  `verify:pack` rejects a manifest that breaks this.

## The steps

### 1. Prepare the release PR

Open a PR against `main` that bumps `version` in `package.json` and moves the
`Unreleased` section of [CHANGELOG.md](CHANGELOG.md) under the new version and
date. Follow the existing convention for the commit message: `chore(release):
prepare stable <version>` (see the 0.1.0 release, PR #12). Update anything
else the version touches, such as README examples that show version output.

Versioning: the package is pre-1.0, so a breaking change bumps the minor
version (0.2.x to 0.3.0) and everything else bumps the patch. A change is
breaking when it changes a command name, an option, an exit code, an
`error.code`, a field of a result, or where a credential is read from. Every
breaking change gets a migration note in the changelog.

### 2. Let CI verify it

[.github/workflows/ci.yml](.github/workflows/ci.yml) runs on every push and
pull request:

1. `pnpm install --frozen-lockfile`
2. `pnpm typecheck`
3. `pnpm lint:check` (format check, then oxlint)
4. `pnpm test` (unit and contract tests; in-process, no network, no real waiting)
5. `pnpm test:e2e` (builds `dist/modem.js` and runs it as a subprocess against a fake Modem on localhost)
6. `node scripts/verify-pack.mjs`

A second job, `hosts`, installs the real `claude` and `codex` CLIs from npm and runs `pnpm test:hosts`
(each test in a throwaway HOME; nothing signs in). It also runs weekly, so a change in either tool is
noticed without a push. `cursor-agent` is not installed in CI; run `pnpm test:hosts` on a machine that
has it before a release that changes `mcp install`.

There is no publish workflow. CI proves the package is releasable; it never
publishes. Merge only when CI is green.

### 3. Publish from a clean local checkout

Publishing is manual and runs from the machine of whoever releases. From the
merged `main` commit:

```bash
git checkout main && git pull
test -z "$(git status --porcelain)" || { echo "Working tree is not clean" >&2; exit 1; }
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" || { echo "Local main is not origin/main" >&2; exit 1; }
pnpm install --frozen-lockfile
pnpm run release
```

The two guards matter because `pnpm publish` packages the working tree, not a
commit. The first catches local modifications and untracked files, which
`git checkout main && git pull` keeps and `prepack` would build into the
tarball. The second catches a clean local `main` that carries unpushed
commits: the tree is clean, but it is still not the merged release commit.
Together they guarantee the published bytes come from `origin/main`.

`release` is defined in `package.json` as:

```
pnpm run verify:pack && pnpm publish --access public
```

so the pack verification always runs immediately before the publish, on the
same tree that gets published. Publishing needs an npm account with publish
rights on the `@modem-dev` scope.

### 4. Confirm the published package

```bash
npm view @modem-dev/cli version
```

Then install it somewhere clean and confirm the executable reports the new
version:

```bash
npx -y @modem-dev/cli@latest --version
```

## What `verify:pack` proves

[scripts/verify-pack.mjs](scripts/verify-pack.mjs) is the release gate. It is
a release-time check, not a unit test: it shells out to `npm pack`, which runs
the real `prepack` and produces the same tarball a publish would. It then:

- **Checks the normalized manifest.** npm rewrites the manifest during pack;
  the check confirms `bin.modem` survived as `dist/modem.js` and that no
  dependency uses a `workspace:` or `catalog:` specifier.
- **Installs the tarball into an empty consumer project.** A separate
  temporary project does a real production-only install, so a missing
  production dependency cannot be masked by the checkout's `node_modules`.
- **Runs the installed CLI.** It confirms `--version` matches the manifest,
  `auth login --help` exposes `--no-open`, a generated command
  (`topics list --help`) works, `commands list` reports the bundled spec and
  one command for every operation in `openapi/openapi.json`, and `skill path`
  resolves to the bundled agent skill. It also checks the onboarding surface: `modem
init` prints the bundled agent guide byte for byte, `modem status --json`
  reports a fresh machine as signed out, and the `mcp`, `ask`, `org` and
  `integrations connect` commands are present.
- **Checks what is not shipped.** The executable must not contain the test
  fake or import the development-only MCP server library, and the tarball
  must hold nothing beyond `dist/modem.js`, `skills/`, the manifest, the
  README, the changelog and the license. The CLI runs with a closed environment, so a
  developer's `MODEM_API_KEY` cannot change the result, and with
  `MODEM_TELEMETRY=0`, so the setup commands it runs report nothing to the
  real service.

No `MODEM_CATALOG_FILE` is set, and any attempt by the packed CLI to open a
network connection fails the check, so everything above works from the package
alone. The check itself runs offline against a warmed pnpm store.

## Current gaps

- Releases are not tagged in git. The published versions on the registry and
  [CHANGELOG.md](CHANGELOG.md) are the release history.
- Publishing depends on one person's local npm credentials; there is no
  automated or provenance-attested publish.
