# AGENTS.md

`@modem-dev/cli`: the `modem` command, for people at a terminal and for coding agents. Node 22.13 or newer (developed on 24), TypeScript, pnpm.

## Working agreement

Finish the task you were given, including the checks below and any failure your change caused.
Prove a behavior change by running the CLI (`node bin/modem.js …` runs it from source), not by the gates alone.
Keep to the requested scope. A request for a review ends with findings, not edits.
Settle routine choices from the code. Ask when a missing decision changes behavior, the public contract, or anything outside this repository.
Leave working-tree changes you did not make alone. Say what you did not verify.

## Read first

For every task:

- `.agents/rules/guidelines.md`: code style, types, errors, the IO boundary, dependencies
- `.agents/rules/security.md`: credentials, files, untrusted text, telemetry

For the work at hand:

- `.agents/rules/cli-contract.md`: commands, options, output, exit codes, error codes, environment variables
- `.agents/rules/testing.md`: any behavior change, any test
- `.agents/rules/commits-and-prs.md`: committing or opening a pull request
- `.agents/rules/releases.md`: versions, the changelog, publishing

Background: `docs/DESIGN.md` says why the CLI works as it does. `skills/modem-cli/` ships to users' agents and is part of the product.

## Checks

```bash
pnpm typecheck
pnpm lint:check      # formatting, then lint; `pnpm format` fixes formatting
pnpm deadcode
pnpm test:coverage   # everything `pnpm test` runs, and fails below the coverage thresholds
pnpm test:e2e        # builds dist/modem.js and runs it as a subprocess
pnpm verify:pack     # packs, installs and runs the tarball
```

CI runs all of them. Documentation-only changes need `pnpm lint:check` and `pnpm test`.
