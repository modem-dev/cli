# Testing

Every behavior change needs a test. Every bug fix needs one that fails without the fix.

## Architecture

Everything outside the process is injected, so nothing is mocked:

- `createCliHarness` (`src/testing/cli-harness.ts`) runs whole commands through `runModemCli` with an in-memory filesystem, a fake Modem and a fake clock. Start here.
- `FakeModem` (`src/testing/fake-modem.ts`) is the one stand-in for Modem and its sign-in service. Extend it rather than stubbing responses in a test, so every suite sees the same contract.
- `createTestCliIo` (`src/core/test-cli-io.ts`) is `CliIo` alone, for testing one module.

## Rules

- No module mocking (`vi.mock`, `vi.doMock`); lint rejects it. If something cannot be replaced, inject it.
- Never contact a real service. Tests that need a socket use a server on `127.0.0.1`.
- No sleeps and no retries. Advance the injected clock; a flaky test is a bug in the test or the code.
- Pin time. Use the harness clock or pass a fixed `now`; never assert on the machine's date.
- A test that touches the real filesystem uses its own temporary directory and removes it.
- Assert what a user or agent relies on: exit code, `error.code`, envelope fields, requests sent, files written. Not a private function's calls.
- Cover the refusal as well as the success, above all where credentials or files are involved.
- No `.only` and no `.skip`.

## Suites

Tests sit beside the code they cover. The suffix says where they run.

| Files                             | Command            | What it proves                                                                                  |
| --------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------- |
| `*.test.ts`                       | `pnpm test`        | Logic and command contracts, in-process. A few start real child processes or loopback servers   |
| `*.e2e.test.ts` in `src/e2e/`     | `pnpm test:e2e`    | The built executable, as a subprocess with an empty `HOME`, against the fake over localhost     |
| `*.hosts.test.ts` in `src/hosts/` | `pnpm test:hosts`  | Real coding-agent CLIs read what `modem mcp install` writes. Skips tools that are not installed |
| `scripts/verify-pack.mjs`         | `pnpm verify:pack` | The published tarball installs and runs with no network                                         |

`pnpm test:coverage` runs the `pnpm test` suite and fails below the thresholds in `vitest.config.ts`. CI runs it. Do not lower a threshold to fit a change without a reason.

Put a case in the cheapest suite that can fail for it. Changes to `modem mcp install` also need `pnpm test:hosts`.
