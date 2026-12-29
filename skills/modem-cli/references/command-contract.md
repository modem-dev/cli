# Modem CLI command contract

What scripts and agents can rely on. `modem <command> --help` lists options; `modem describe <resource> <action>` has the schemas of a resource command.

## Output

A command writes one result: `text` when stdout is a terminal, `json` otherwise. `--json` and `--format text|json|pretty` choose explicitly (`pretty` is indented JSON). In both JSON formats the result is one envelope on stdout:

```json
{ "protocol_version": "1", "ok": true, "data": {}, "meta": {} }
```

```json
{
    "protocol_version": "1",
    "ok": false,
    "data": null,
    "error": { "code": "CLI_AUTH_REQUIRED", "message": "…", "retryable": false, "details": { "reason": "missing" } },
    "meta": {},
    "next_steps": [{ "action": "authenticate", "argv": ["modem", "auth", "login"] }]
}
```

- `data` is also `null` for a write the server answered with an empty body.
- `meta` holds what applies of `operation_id`, `status`, `request_id`, `retry_after`, `pagination`, `batch_summary`, `history` and `item_count`.
- `error.retryable` is true when the same command could succeed later without a change.
- `error.details` depends on the code. `field_issues[]` is `{ path, message, code }`.
- `next_steps` is on failures only and holds at most one command. Its `action` is `authenticate`, `check_status`, `confirm`, `inspect_command_schema`, `inspect_skill_status`, `list_commands`, `list_profiles`, `list_tools`, `resume`, `show_help`, `show_profile` or `sign_out`.
- Progress, prompts and links for a person go to stderr in every format. So does a failure in `text` or `jsonl`, and any failure when stdout cannot be written (`CLI_OUTPUT_WRITE_FAILED`).
- `modem api`, `--format jsonl`, `--jq`, `--help` and `--version` print no envelope on success. Neither do `modem init` (Markdown) and `modem skill path` (a bare path) without a JSON format.

### Commands in results

A field named `argv` or ending in `_argv` holds a command as an array of arguments; `ran_argv` holds a list of them. Execute the array; do not join it into a shell string.

An argument of the form `<…>`, such as `<code>`, is a placeholder, and an argv that contains one is a template: replace it, then run. Any other argv runs as it is. Under `--profile` or `MODEM_PROFILE`, `modem` commands in results already name the profile.

## Exit codes

| Exit         | Meaning                                           | API status |
| ------------ | ------------------------------------------------- | ---------- |
| `0`          | Success, including `--no-wait`                    | 2xx        |
| `1`          | Runtime, network or server failure; partial batch | 3xx, 5xx   |
| `2`          | Sign-in needed                                    | 401        |
| `3`          | Usage error, invalid input, or refused            | other 4xx  |
| `4`          | Not found                                         | 404        |
| `5`          | Rate limited                                      | 429        |
| `6`          | Still waiting on a person or a long run           |            |
| `130`, `143` | Interrupted: SIGINT, SIGTERM (`CLI_INTERRUPTED`)  |            |

Exit `6` is always `retryable` and carries a `resume` next step, except for an `ask` whose start was not confirmed ([below](#ask)). When the reader of stdout goes away (`modem … | head`), the command stops and exits `0`.

## Error codes

A failure the API answered carries the server's own code, such as `NOT_FOUND`, or `HTTP_<status>` when it sent none; a 401 is always `CLI_AUTH_REQUIRED`. The CLI's own codes start with `CLI_`. These, and the ones in the sections below, have a specific recovery. For any other, act on the exit code and `error.message`.

- `CLI_INPUT_JSON_INVALID`, `CLI_INPUT_OBJECT_REQUIRED` (3): pass one JSON object. `CLI_INPUT_UNREADABLE`, `CLI_INPUT_FILE_PATH_EMPTY` (3): fix the `@file` or stdin.
- `CLI_JSONL_REQUIRES_RECORDS` (3): only a paginated list streams records; use `--format json`.
- `CLI_INPUT_VALIDATION_FAILED`, `CLI_PATH_PARAMETER_VALIDATION_FAILED` (3): fix `field_issues`; the next step shows the schema.
- `CLI_COMMAND_UNKNOWN`, `CLI_COMMAND_ACTION_UNKNOWN`, `CLI_COMMAND_ACTION_REQUIRED` (3): pick from `candidates`.
- `CLI_NETWORK_REQUEST_FAILED`, `CLI_HTTP_HEADER_TIMEOUT`, `CLI_HTTP_BODY_TIMEOUT`, `CLI_HTTP_BODY_TOTAL_TIMEOUT`, `CLI_NETWORK_RESPONSE_READ_FAILED` (1): repeat a read; for a write see [Writes and retries](#writes-and-retries).
- `CLI_HTTP_RESPONSE_TOO_LARGE`, `CLI_PAGINATION_RESPONSE_TOO_LARGE` (1): use `--limit` or filters, or `modem api --output-file`.
- Any exit 5: wait `meta.retry_after` when present, then repeat.
- `CLI_OUTPUT_EXISTS`, `CLI_OUTPUT_SYMLINK_REJECTED`, `CLI_OUTPUT_PATH_INVALID` (3): nothing was sent; choose another `--output-file`.
- `CLI_JQ_FAILED` (1): read `jq_stderr`, or `termination` when a limit ended jq. `CLI_JQ_NOT_FOUND` (1): install `jq`, or leave out `--jq`.
- `CLI_CREDENTIAL_LOCKED` (1): another `modem` process holds the lock at `path`; repeat when it is done. `CLI_CREDENTIAL_TIMEOUT` (1): repeat.
- `CLI_CREDENTIAL_WRITE_FAILED`, `CLI_CREDENTIAL_PATH_UNSAFE` (1): a person repairs the file or directory the message names.
- `CLI_HOME_REQUIRED` (3): set `HOME`. For a sign-in, `MODEM_API_KEY` works without one; for `modem mcp` and `modem skill`, so does `--scope project`. `CLI_ORIGIN_OVERRIDE_INVALID` (3): fix the endpoint variable or option.
- `CLI_ORG_SLUG_REQUIRED` (3): pass `--org` or set `MODEM_ORG_SLUG`.
- `CLI_PROFILE_UNKNOWN` (3): pick one from `modem profile list`. `CLI_PROFILE_UNUSABLE` (3): repair `path`, or choose another with `modem profile use`. `CLI_PROFILE_SIGNED_IN` (3): sign the profile out before you remove it.
- `CLI_CATALOG_FILE_INVALID` (3), `CLI_CATALOG_INVALID` (1): fix or unset `MODEM_CATALOG_FILE`.
- `CLI_SKILL_INSTALL_CONFLICT`, `CLI_SKILL_STALE_LINK_REPAIR_REFUSED`, `CLI_SKILL_UNINSTALL_REFUSED` (3): the CLI did not write what is there; ask before you remove it.

## Sign-in

The credential is `MODEM_API_KEY` when set, otherwise the active profile's stored sign-in. Either acts in one organization, which `modem auth status` reports with the `person` and `role`.

`CLI_AUTH_REQUIRED` (exit 2) says why in `details.reason`:

| Reason                   | Meaning                                        | Recovery            |
| ------------------------ | ---------------------------------------------- | ------------------- |
| `missing`                | Nothing is stored                              | `modem auth login`  |
| `invalid`, `unprotected` | Malformed file, or other users can read it     | `modem auth login`  |
| `unreadable`, `insecure` | Unreadable, a link, or another user's file     | A person repairs it |
| `rejected`, `signed_out` | The server refused or ended the sign-in        | `modem auth login`  |
| `other_origin`           | It was made against other endpoints            | `modem auth login`  |
| `legacy_api_key`         | A key file from CLI 0.2.0; the key is not sent | `modem auth login`  |

`details.source: "environment"` means the problem is `MODEM_API_KEY`: replace or unset it.

`modem auth login --email <email> --no-wait --json` returns `status: "pending"` with `verification_url`, `expires_at`, `waiting_for` and `resume_argv`. The person approves on that page and reads back a code; `modem auth login --resume --code <code> --json` finishes with `status: "signed_in"`. `modem org switch --no-wait --json` starts the same flow for another organization.

| Code                              | Exit | What to do                                                     |
| --------------------------------- | ---- | -------------------------------------------------------------- |
| `CLI_LOGIN_PENDING`               | 6    | Act on `waiting_for`, below                                    |
| `CLI_LOGIN_CODE_REQUIRED`         | 3    | Ask for the code                                               |
| `CLI_LOGIN_CODE_INVALID`          | 3    | Ask for the code again                                         |
| `CLI_LOGIN_EMAIL_REQUIRED`        | 3    | Ask for the email; pass `--email`                              |
| `CLI_LOGIN_EMAIL_INVALID`         | 3    | Ask for the email again                                        |
| `CLI_LOGIN_EXPIRED`               | 2    | Start again                                                    |
| `CLI_LOGIN_DENIED`                | 2    | Start again                                                    |
| `CLI_LOGIN_ALREADY_CLAIMED`       | 2    | Start again                                                    |
| `CLI_LOGIN_RESUME_UNKNOWN`        | 3    | Nothing is pending for these endpoints; start again            |
| `CLI_LOGIN_RESUME_OTHER_PROFILE`  | 3    | The next step resumes it in its own profile                    |
| `CLI_LOGIN_TOO_MANY_ATTEMPTS`     | 5    | Wait, then repeat                                              |
| `CLI_SIGN_IN_RATE_LIMITED`        | 5    | Wait `retry_after_seconds` when present, then repeat           |
| `CLI_SIGN_IN_REFUSED`             | 2    | `modem auth login --force`                                     |
| `CLI_SIGN_IN_SERVICE_UNAVAILABLE` | 1    | Repeat; a stored sign-in is kept                               |
| `CLI_SIGN_IN_UNAVAILABLE`         | 1    | No browser sign-in here; use `MODEM_API_KEY`                   |
| `CLI_SIGN_IN_DISCOVERY_FAILED`    | 1    | Check the endpoints; repeat when `retryable`                   |
| `CLI_SIGN_IN_FAILED`              | 1    | Read `error.message`                                           |
| `CLI_ORGANIZATION_REQUIRED`       | 2    | `modem auth login --force`, and pick an organization           |
| `CLI_ORGANIZATION_CHANGED`        | 2    | Follow the next step                                           |
| `CLI_ORGANIZATION_FIXED`          | 3    | An API key has one organization; unset it to switch            |
| `CLI_SIGN_OUT_FAILED`             | 1    | The sign-in is kept; repeat, or add `--local` to skip revoking |

- `waiting_for` is `approval` (the code came first: ask the person to approve, then repeat), `organization_selection` (relay `verification_url`; they must pick one) or `code` (relay `verification_url` and ask for its code).
- A link lasts five minutes; after that, `modem auth login --resume --json` prints a new one.
- `details.local_state_outcome: "applied"` means the sign-in was stored before the failure. Do not sign in again.
- `modem auth logout` returns `removed` and `revoked`. `api_key_still_valid` means that a deleted key file's key still works.

## Status

`modem status` exits `0` whenever it can report. `ready` is true when the credential works, an integration is connected, and the MCP server does not refuse the credential.

- `auth.state`: `signed_in`, `api_key`, `signed_out` or `error`
- `organization.state`: `selected` or `unknown`
- `integrations.state`: `connected`, `none_connected` or `unknown`
- `mcp.state`: `reachable`, `unreachable`, `refused` or `unknown`
- `skill[].state`: `linked`, `copied`, `outdated`, `stale_link` or `conflict`
- `next_steps[].step`: `sign_in`, `replace_api_key`, `connect_integration`, `install_skill`, `update_skill`, `resolve_skill_conflict` or `check_again`; `detail` says what to do, and `argv` is the command

## Integrations

`modem integrations connect <slug>` returns `status: "connected"`, or with `--no-wait` `status: "pending"`, `connect_url` and `resume_argv`. `warning` is set when the person's role cannot connect integrations.

- `CLI_INTEGRATION_CONNECT_PENDING` (6): nobody has finished at `connect_url` yet; resume.
- `CLI_INTEGRATION_LOCKED` (3): needs a plan upgrade. `CLI_INTEGRATION_NOT_CONNECTABLE` (3): there is nothing to connect.
- `CLI_INTEGRATION_NOT_FOUND` (4): pick a slug from `modem integrations list`.

## Input

- `--input` takes one JSON object: a literal, `@file`, or `-` for stdin. It has exactly the shape `modem describe` shows, including wrappers such as `{"companies":[…]}`.
- `modem api --data` takes a body the same three ways and sends its bytes unchanged. A body declared as JSON must be valid JSON; nothing else is checked.
- A file must be a regular file, not a link. Files and stdin are limited to 16 MiB.
- `--dry-run` validates without signing in or sending, and does not repeat your input.

## Writes and retries

Every write through a resource command or `modem api` carries an `Idempotency-Key`: yours from `--idempotency-key`, otherwise a generated one. With `--no-idempotency` it carries none, and a failure is never retryable.

`details.request_outcome` says what is known after a failure:

- `unknown`: the write was sent and no complete answer arrived. Run the same command, with the same input, and `--idempotency-key <details.idempotency_key>`.
- `applied`: the server accepted it (`details.request_status`) and only the result was lost. Repeat it with the same key when `error.message` says so, never with a new one.
- absent: the write was not sent, or the server answered with a failure. Follow the code, and reuse `details.idempotency_key` when there is one.

The CLI does not print your command back, because arguments can hold secrets. Retryable statuses are 408, 429 and 5xx except 501. A failed `modem api` call prints the server's body and no key, so pass your own key when you may need to repeat it.

`modem topics merge` is not supported by the API, which answers `501`, or `404` for an archived topic. Use `modem topics archive`.

### Batch writes

A batch can answer 200 while rows fail. Judge it by its summary: `meta.batch_summary` on success, `error.details.batch.summary` on failure.

| `outcome`       | Reported as                                | Meaning                                             |
| --------------- | ------------------------------------------ | --------------------------------------------------- |
| `complete`      | Success                                    | No row failed                                       |
| `partial`       | `CLI_BATCH_PARTIAL_FAILURE`, exit 1        | `failed_identifiers[]` names the failed rows        |
| `indeterminate` | `CLI_BATCH_RESPONSE_INDETERMINATE`, exit 1 | Some rows are unaccounted for; see `binding_reason` |

- The counts are `requested_count`, `confirmed_success_count`, `confirmed_failure_count` and `unresolved_count`. `batch.results` has the server's rows.
- After `partial`, send only the failed rows. After `indeterminate`, read the records before you send anything.
- `topics bulk-update` skips topics it does not find: `complete`, with `unchanged_count` and `unchanged_ids`.
- An operation that reports nothing about its rows, such as `identify`, has no summary.

## Lists, files and limits

- A list returns one page. `meta.pagination` has `total_count`, `page`, `limit`, `pages_fetched` and `complete`. `--all` returns every page in one envelope.
- `--format jsonl` streams every page, one record per line. Records can precede a failure, so check the exit code. It cannot be combined with `--all`, `--page`, `--jq` or `--dry-run`.
- `meta.history.truncated` means that a history has more entries than it returned. There is no next page.
- `--jq` runs the system `jq` over the success envelope and prints its output unchanged.
- `--output-file <path>` writes the complete output to a new file with mode `0600`. stdout gets a receipt: `path`, `format`, `byte_count` and `sha256`, under `data.artifact` (bare for `modem api`). An existing file, or a link at that path, is refused before anything is sent.
- `modem api` prints the server's exact bytes when piped. On an HTTP failure it prints the server's body and sets the exit code; an empty body, or one that repeats a credential, gives a failure envelope.

Output is never shortened. Limits: 16 MiB for a response, 64 MiB for all pages, 1 GiB for `modem api --output-file`, 30 seconds without data, 5 minutes for one response, and 30 seconds and 64 MiB for `jq`.

## MCP tools

`modem mcp tools` lists each tool's `effect`: `read`, `write`, or `destructive`, which is also used when the server does not say. A tool that is not `read` needs `--yes`; an agent is never prompted. `--dry-run` calls nothing, and `validation.valid` is `null` when the CLI cannot check the tool's schema.

- `CLI_MCP_CREDENTIAL_REFUSED` (3): the server does not accept this credential, and signing in again does not help. Use resource commands.
- `CLI_CONFIRMATION_REQUIRED` (3): repeat with `--yes`, only if the user asked for the change.
- `CLI_MCP_TOOL_UNKNOWN` (4): pick from `modem mcp tools`.
- `CLI_MCP_TOOL_ERROR` (1): the tool ran and failed; `error.message` is its text.
- `CLI_MCP_UNAVAILABLE` (1): repeat when `retryable`.
- `CLI_MCP_REQUEST_FAILED` (1, 3 or 4): the server refused the request; see `error.message`.
- `CLI_MCP_PROTOCOL_UNSUPPORTED` (1): upgrade the CLI.

A call to a tool that is not `read`, sent and never answered, is not retryable and has `request_outcome: "unknown"`: check whether it took effect.

## Ask

`modem ask` returns `status: "completed"` with `conversation_id`, `run_id`, `text` and `follow_up_hint`. `--no-wait` returns `status: "working"` with `resume_argv`. Stopping the command does not stop the run; `details.cancel_argv` does.

- `CLI_AGENT_RUN_PENDING`, `CLI_AGENT_RUN_INTERRUPTED` (6): the run continues; resume.
- `CLI_AGENT_RUN_FAILED` (1): see `agent_error_code`; ask again when `retryable`. `CLI_AGENT_RUN_CANCELLED` (1): the run was cancelled.
- `CLI_AGENT_UNAVAILABLE` (3): the server does not offer the agent to this credential.

`CLI_AGENT_RUN_PENDING` with `request_outcome: "unknown"` means that the start was not confirmed, so there is nothing to resume. Repeat the question with `--idempotency-key <details.idempotency_key>`.

## MCP server registration

`modem mcp install`, `uninstall` and `status` report `host`, `scope`, `path`, `url`, `changed` and `state`. `status` without `--scope` reports both scopes under `installations`, and without `--host` reports every host's scopes under `hosts`. Always pass `--host` and `--scope` to `install`, and a slug to `integrations connect`: only a person at a terminal may leave them out.

| `state`         | Meaning                                                              |
| --------------- | -------------------------------------------------------------------- |
| `installed`     | The host's configuration has this server                             |
| `absent`        | It has no Modem entry                                                |
| `different_url` | Its Modem entry has another URL; `install` replaces it               |
| `incomplete`    | Its Modem entry does not work in this host; `install` repairs it     |
| `conflict`      | The entry named `modem` is not the CLI's and is left alone           |
| `unreadable`    | The file cannot be used; see `note`                                  |
| `manual`        | Nothing was run; run `manual_argv`                                   |
| `unconfirmed`   | The host's configuration does not show the change; run `manual_argv` |

For Claude Code at user scope the CLI runs `claude` itself and lists what it ran in `ran_argv`.

- `CLI_MCP_HOST_CONFIG_CONFLICT`, `CLI_MCP_HOST_CONFIG_UNREADABLE`, `CLI_MCP_HOST_CONFIG_UNSUPPORTED` (3): the file was not changed; a person edits it.
- `CLI_MCP_HOST_CONFIG_CHANGED` (1): another program changed the file; repeat.
- `CLI_MCP_HOST_COMMAND_FAILED` (1): `claude` failed; `restore_argv`, when present, puts back the entry that was removed.
- `CLI_MCP_HOST_SCOPE_UNSUPPORTED` (3): Codex has `user` scope only.

## Discovery

`modem commands list [resource]` and `modem describe <resource> [action]` need no sign-in and no network: resource commands come from the API specification bundled with the CLI. `meta.catalog_source` is `bundled_openapi`, or `local_file` with `MODEM_CATALOG_FILE`. An operation with no command is listed in `meta.excluded_operations` with a `reason`; reach it with `modem api`.
