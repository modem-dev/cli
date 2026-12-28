# Contributing

Thanks for helping with the Modem CLI. Bug reports and small fixes are welcome. For a new command, option or any
change to output, exit codes or error codes, open an issue first so we can agree on the design: scripts and
coding agents depend on that contract.

## Set up

You need Node.js 24 (the version in `.node-version`) and pnpm. The published package supports Node.js 22.13 and
newer; development uses 24 because the source runs as TypeScript directly.

```bash
pnpm install
node bin/modem.js --help    # runs the CLI from source
```

## Checks

A change must pass these, and CI runs all of them:

```bash
pnpm typecheck
pnpm lint:check      # formatting, then lint; `pnpm format` fixes formatting
pnpm deadcode
pnpm test:coverage   # the unit tests, with coverage thresholds
pnpm test:e2e        # builds dist/modem.js and runs it as a subprocess
pnpm verify:pack     # packs, installs and runs the tarball
```

A documentation-only change needs `pnpm lint:check` and `pnpm test`.

## What we look for

- **Tests that fail without your change.** Everything outside the process (network, files, clock, child processes)
  is injected, so tests use the harness in `src/testing/` and never the real network or your home directory.
- **A changelog entry** under `Unreleased` in `CHANGELOG.md` for anything a user would notice. A breaking change
  needs a migration note.
- **No secrets or personal data** in code, tests, fixtures or commit messages. Use `example.test` hosts and
  made-up names.
- **Commit subjects** in the form `type(scope): summary`, such as `fix(auth): refresh the sign-in once`.

The rules in more detail are in [AGENTS.md](AGENTS.md) and `.agents/rules/`; they are written for coding agents
and apply equally to people. [docs/DESIGN.md](docs/DESIGN.md) explains why the CLI works as it does.

## Security problems

Do not open an issue. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
