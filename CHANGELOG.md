# Changelog

Notable changes to `@modem-dev/cli`. Before 1.0, a breaking change bumps the minor version.

## 0.3.3 - 2026-12-29

- On a terminal, three commands ask instead of failing when you leave out what to act on: `modem integrations
  connect` lists the integrations you can connect, and `modem skill install` and `modem mcp install` list the
  coding agents found on this machine, ticked. Anywhere else, and with `--json`, they fail as before.
- `modem mcp status` no longer needs `--host`: without it, it reports every coding agent under `hosts`.
- `modem integrations list`, `modem skill status` and `modem mcp status` print a line per row with a mark, as
  `modem status` does. The integrations list puts what reports a problem first and says once how to connect
  one. Text output only; `--json` is unchanged.
- `modem init` shows a line while it waits on the network.
- `modem skill install --host` takes several agents separated by commas, and the result then lists them under
  `installations`. `modem status` gives one command for every outdated skill copy in a scope, not one per agent.
- `modem init` on a terminal asks with lists instead of typed names. Each step opens with its suggestion ticked,
  so Enter accepts it: arrow keys move, space changes a row, Esc skips the step, and a long list narrows as you
  type. The skill and MCP steps tick every coding agent found on this machine and say which already have them;
  when all of them do, the step asks nothing. Integrations already connected are summed up in a line instead
  of a table.
- Where a list cannot be drawn (`--interactive` off a terminal, or `TERM=dumb`), each step prints numbered rows
  and reads one line: numbers or names, `n` for none, or an empty line for the rows marked as suggested. An
  empty line used to skip the skill and MCP steps; answer `n` to skip them now. The integrations step asks
  once instead of again after each connection. Input that ends still changes nothing.
- `modem status` and the summary `modem init` ends with line up their values in a column, mark what is done,
  not done and wrong apart (`✓`, `○`, `!`), fold a long list of integrations, and put each next command on a
  line of its own. `--json` output is unchanged.
- `modem auth login` and `modem init` say the email can be one to sign up with, not only an existing account's.
- New environment variables read: `NO_COLOR` leaves color out of the lists; `TERM=dumb` turns them off.

## 0.3.2 - 2026-12-28

- The README links to the source repository for the changelog, the agent guide, the command contract, issues and
  the security policy.

## 0.3.1 - 2026-12-28

- Node.js 22.13 and newer is supported; 0.3.0 needed Node.js 24.
- The README's links work from the npm page, and it gains a quick start, a troubleshooting table and
  where to get help. The package's `homepage` and `bugs` fields point at the documentation and support address.
- The agent setup guide (`modem init`) ends with an optional step that creates the person's first automation, from
  a template or their own description, through the `create_automation` MCP tool.

## 0.3.0 - 2026-12-28

Changes are relative to 0.2.0, the last published version.

### Breaking

**Signing in**

- `modem auth login` signs a person in through the browser instead of asking for an API key. The person picks one
  organization, and every command acts in it. Run `modem auth login` again after you upgrade.
- An API key file that 0.2.0 wrote is refused (`CLI_AUTH_REQUIRED`, reason `legacy_api_key`), and its key is not
  sent. In CI, put the key in `MODEM_API_KEY` and delete the file. `modem auth logout` deletes it; revoke the key in
  the dashboard.
- `modem auth logout` ends the sign-in on the server before it deletes it, and fails with `CLI_SIGN_OUT_FAILED` when
  it cannot. `--local` only deletes. The result has `revoked` and no longer `revoke_url`.
- The result of `modem auth login` is `status`, `person`, `organization` and `role`, without `credential_path`.

**Output**

- Results on a terminal are text instead of JSON, and failures go to stderr. Pass `--json` or `--format pretty` for
  JSON. Output in a pipe is still one JSON envelope.
- Large results stay on stdout. 0.2.0 wrote more than 40 KB to a file in `~/.cache/modem` and printed a receipt.
  Use `--output-file` to get a file. Gone: `MODEM_OUTPUT_BUDGET_BYTES`, `automatic` in receipts,
  `meta.externalized` and `error.details.artifact`.
- With `--format jsonl`, every failure goes to stderr, usage and sign-in failures included.
- Response fields are no longer replaced with `[REDACTED]` because of their name, and neither are request values that
  a response repeats. Only credentials the CLI holds or you pass in a request header are redacted.
- New exit codes: `6` for work that waits on a person or a long run, and `130` or `143` for an interrupt. A script
  that treats every nonzero exit as a failure should handle `6`.

**Retrying writes**

- A failed write is repeated with its idempotency key: run the same command with the `--idempotency-key` that the
  failure reports. The CLI no longer saves requests or prints a command to replay them. `error.details.request_outcome`
  is `unknown` or `applied`.
- Removed options: `--replay-file`, `--replay-sha256`, `--consume-replay` and `--data-sha256` on `modem api`,
  `--input-sha256` on resource commands, and `--expected-org-id` on both.
- Removed `next_steps` actions: `retry_request`, `replay_request` and `verify_identity`.
- A write with `--no-idempotency` is never reported as retryable.

**Resource commands**

- Commands come from the API specification bundled with the CLI, not from one downloaded at run time. A new API
  resource gets a command when you upgrade; `modem api` reaches it before that. `meta.catalog_source` is
  `bundled_openapi` instead of `remote_openapi`. `XDG_CACHE_HOME` is no longer read, and `~/.cache/modem` can be
  deleted.
- `modem topics archive` and `unarchive` use the API's archive operation and return its receipt (`topicId`, `archived`,
  `archivedAt`, `archivedByUserId`, `archivedReason`) instead of the topic.
- Batch results are read by each row's own outcome. Reordered or repeated rows, and merge and bulk-update counts, no
  longer fail a batch. The `binding_reason` values that are left are `result_envelope_absent`,
  `result_envelope_invalid` and `result_cardinality_mismatch`. Two creates with the same name are sent.

**Skill**

- `modem skill install` copies the skill. `--link` is optional and links it as before. The result no longer has
  `repaired`. `modem skill install`
  replaces a link that 0.2.0 made, unless it points to another installed copy of the CLI; delete that link yourself.

**Renamed error codes**

- One condition now has one code. In a script that matches on codes, replace:
    - `CLI_INPUT_FILE_UNREADABLE` with `CLI_INPUT_UNREADABLE`
    - `CLI_JSONL_REQUIRES_LIST` with `CLI_JSONL_REQUIRES_RECORDS`
    - `CLI_SKILL_HOME_REQUIRED` with `CLI_HOME_REQUIRED`
    - `CLI_PATH_ID_REQUIRED` with `CLI_ARGUMENT_REQUIRED`
    - `CLI_COMMAND_RESOURCE_UNKNOWN` with `CLI_COMMAND_UNKNOWN`; the valid names are in `details.candidates`, not
      `details.resources`
- `modem describe <resource> <action>` with an unknown action fails with `CLI_COMMAND_ACTION_UNKNOWN`, not
  `CLI_COMMAND_UNKNOWN`.
- `modem api --data` with a missing file, a bare `@` or invalid JSON fails with `CLI_INPUT_UNREADABLE`,
  `CLI_INPUT_FILE_PATH_EMPTY` or `CLI_INPUT_JSON_INVALID`, not `CLI_USAGE_ERROR`.
- `CLI_HOME_REQUIRED` exits `3` instead of `1`.

**Removed error codes**

- Sign-in: `CLI_LOGIN_NOT_INTERACTIVE`, `CLI_LOGIN_NO_KEY`, `CLI_LOGIN_VERIFY_UNEXPECTED_RESPONSE`,
  `CLI_PROMPT_CANCELLED`, `CLI_PROMPT_NOT_INTERACTIVE`, `CLI_ORGANIZATION_MISMATCH`
- Replay and recovery: every `CLI_API_REPLAY_*` and `CLI_RECOVERY_*` code, `CLI_API_DATA_REQUIRED`,
  `CLI_API_REQUEST_BOUNDS_EXCEEDED`, `CLI_INPUT_REQUIRED`
- Output and catalog: `CLI_OUTPUT_BUDGET_INVALID`, `CLI_OUTPUT_CACHE_INVALID`, `CLI_JQ_OUTPUT_BUDGET_EXCEEDED`,
  `CLI_CATALOG_UNAVAILABLE`, `CLI_FS_ANCESTOR_SYMLINK_REJECTED`
- Requests: every `CLI_API_RESPONSE_SECRET_*` code, `CLI_REQUEST_HEADERS_TOO_MANY`, `CLI_REQUEST_HEADERS_TOO_LARGE`,
  `CLI_REQUEST_HEADER_TOO_LARGE`, `CLI_CAPABILITY_UNAVAILABLE`

### Added

- `modem init`: interactive setup for a person, or a guide for a coding agent.
- `modem status`: sign-in, organization, integrations, MCP server, skill, and what to do next.
- `modem auth login --no-wait`, `--resume` and `--code`, for agents that cannot type into a prompt, and
  `modem auth status`.
- `modem org switch`.
- `modem ask`: ask the Modem agent, follow up, resume and cancel.
- `modem mcp tools`, `describe` and `call`, and `modem mcp install`, `uninstall` and `status` for Claude Code, Cursor
  and Codex.
- `modem integrations list` and `connect`.
- Commands for `automations`, `automation-templates` and `stories`.
- `modem skill uninstall`, and `modem status` reports an outdated copy of the skill.
- Profiles for more than one deployment: `modem profile`, `--profile` and `MODEM_PROFILE`.
- `MODEM_API_KEY`, `MODEM_APP_URL`, `MODEM_API_URL`, `MODEM_MCP_URL` and `MODEM_AUTHKIT_DOMAIN`.
- Every command accepts `--json` and `--format`, and `--format text`.
- `modem describe` covers `topics unarchive` and `topics url`.
- Setup commands report their progress to Modem. The README says what is sent. `MODEM_TELEMETRY=0` or
  `DO_NOT_TRACK=1` turns it off, and `MODEM_API_KEY` does too.

### Changed

- `modem topics url` and `--include-url` take the organization from the sign-in when neither `--org` nor
  `MODEM_ORG_SLUG` is given, and link to the active profile's dashboard.
- `modem topics bulk-update` reports the topics it did not find in `meta.batch_summary.unchanged_ids`.
- `modem api --output-file` streams up to 1 GiB for every method, not only for `GET` and `HEAD`.
- `--output-file` works in linked directories. A path that cannot be written is refused before the request is sent
  (`CLI_OUTPUT_PATH_INVALID`).
- `modem api` no longer limits the number or size of request headers. It refuses `Expect` and `Keep-Alive`.
- A bad `MODEM_CATALOG_FILE` fails only the commands that need it.
- `--jq` works with jq 1.6.

### Fixed

- A write the server answers with an empty body succeeds with `data: null`.
- A write whose response is too large, breaks off or times out after a 2xx is reported as `applied`.
- `modem api` prints the server's exact bytes, and paths with `%25` or a colon work.
- The time limit for a response grows with the size of the request body.
- `modem … | head` exits `0`, and output that cannot be written is reported instead of lost.
- The package declares the MIT license and includes its text.

### Security

- A credential is sent only to the API and MCP server it was made for, and never follows a redirect.
- Text from a server cannot send control sequences to a terminal, whichever command prints it.
- `zod` is updated to 4.6.7, which fixes GHSA-mrhx-c7xc-m3w5.

## 0.2.0 - 2026-08-28

- Every command writes one JSON envelope, for success and failure, with at most one recovery command.
- `--jq` replaces `--fields`.
- `--format jsonl` streams every page of a list.
- `modem commands list` and `modem describe` discover commands in stages.
- Batch writes report which rows are confirmed, failed or unresolved.
- Resource commands are built from the live API specification.

## 0.1.0 - 2026-08-19

First release: sign in with an API key, resource commands for the public API, `modem api`, and a bundled agent skill.
