# CLI contract

Scripts and agents depend on what the CLI prints. The full contract is `skills/modem-cli/references/command-contract.md`, which ships to users: change it in the same pull request as the behavior.

## Output

- One result per command. Off a terminal, or with `--json`, it is one envelope on stdout: `protocol_version`, `ok`, `data`, `meta`, and on failure `error` and sometimes `next_steps`.
- On a terminal it is text on stdout, and a failure is `error:`, `code:` and `next:` (or `template:`) on stderr. With `--format jsonl`, stdout holds records only and every failure envelope goes to stderr.
- Progress, prompts and links go to stderr in every format, before the command blocks.
- Every command accepts `--json` and `--format`. A test walks the command tree to check.
- Write results with the helpers in `src/output/`, never `io.writeStdout` with hand-built JSON.

## Exit codes

`0` success, `1` runtime, network or server failure, `2` sign-in needed, `3` usage error or refused, `4` not found, `5` rate limited, `6` still waiting on a person or a long run. `6` comes with `retryable: true`, and with a `resume` next step whenever the command can be resumed. An interrupt exits `130` or `143`. Do not add a value.

## Commands in results

- `next_steps[].argv` is an argument array that can be executed as given: no shell quoting. When the user must supply a value, write it as `<name>`: an argv with such an argument is a template, and text output labels it `template:`.
- Name any other field holding a command `argv` or `<something>_argv` (a list of them for `ran_argv`). That name is what makes the CLI add `--profile` to it.
- `modem mcp call` runs a tool the server does not mark read-only only with `--yes` or a "y" at a terminal. Generated writes and `modem ask` run as typed. Both `mcp call` and generated writes take `--dry-run`; give it to any new command that sends a write.

## Breaking changes

These break users: removing or renaming a command, option, error code, envelope or result field, `next_steps` action or environment variable; changing an exit code or a default; reading a credential from somewhere else.

- Adding any of them is not breaking.
- Every breaking change gets a `CHANGELOG.md` entry that says how to migrate, and `!` in the commit subject.
- Prefer a new name beside the old one when both can work.

## Documentation

- User-visible changes update `README.md` and `CHANGELOG.md`. Changes an agent must know about also update `skills/modem-cli/`.
- Every environment variable the CLI reads is in the README's "Environment variables" table. `tools/docs/documented-environment.test.ts` checks both directions.
- Generated commands come from `openapi/openapi.json`. Refresh it with `pnpm openapi:refresh`; do not edit it.
