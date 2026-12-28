---
name: modem-cli
description: Use the Modem CLI from an agent: set up and sign in, ask the Modem agent about customers, call Modem MCP tools, and read or change topics, companies and people through the public API with validated input, pagination and recovery.
---

# Modem CLI

Modem is a CRM for software teams: it gathers customer conversations from chat, support tools and issue trackers into topics, companies and people. Use this skill when an agent works with Modem from a shell. This file teaches the stable workflow; [`references/command-contract.md`](references/command-contract.md) holds the full output, exit-code, artifact and recovery contract, and [`references/agent-setup.md`](references/agent-setup.md) is the first-time setup guide (`modem init` prints the same text).

## Choose the path

| Need                                                                         | Use                                                                                  |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A question about the organization's customers, topics or conversations       | `modem ask "<the user's question as written>"`                                       |
| Read or change specific records by ID with a known shape                     | `modem <resource> <action>` (`modem commands list` to discover)                      |
| A Modem MCP tool with no resource command (docs search, merges, automations) | `modem mcp tools`, then `modem mcp call <tool>`                                      |
| First use, or `CLI_AUTH_REQUIRED`                                            | `modem status --json`, then [`references/agent-setup.md`](references/agent-setup.md) |

## Rules for every command

1. Pass `--json`. The result is one envelope on stdout: `ok`, `data`, `meta`, and on failure `error.code`, `error.message`, `error.retryable`, `error.details` and sometimes `next_steps`. Progress and links for a person go to stderr.
2. Read the exit code: `0` success, `1` failure, `2` sign-in needed, `3` usage or refused, `4` not found, `5` rate limited, `6` still waiting on a person or a long run.
3. When a failure carries `next_steps[0].argv`, execute it once as an argument array (never join it into a shell string), then evaluate the new result.
4. Exit `6` is not an error. Re-run `next_steps[0].argv` later, or report the work as pending. Never treat a printed link or a `--no-wait` exit 0 as proof that a person finished; only `modem status`, `modem auth status` and `modem integrations list` are evidence.
5. A warning about the invocation itself (a deprecation, for one) is in `meta.warnings` as `{code, message}` and on stderr; tell the user about it.
6. Never ask for, read or print a credential (the sign-in code a person reads off the page is not one). Sign-in happens in the person's browser; CI uses `MODEM_API_KEY` from its environment. Do not read `~/.modem/`.

## Sign-in and organization

- `modem status --json` reports `auth`, `organization`, `integrations`, `mcp`, `skill`, `ready` and ordered `next_steps`. It exits 0 while setup is unfinished.
- Sign-in is WorkOS Agent Registration (<https://api.modem.dev/auth.md>). Ask the person for the email they sign in to Modem with, then `modem auth login --email <email> --no-wait --json`: relay `verification_url` to them. On that page they sign in, pick an organization, approve, and get a short code. Ask them for it and run `resume_argv` with `<code>` replaced: `modem auth login --resume --code <code> --json`. The link lasts five minutes; `modem auth login --resume --json` without a code prints a fresh one.
- Exit `6` (`CLI_LOGIN_PENDING`) means the person is not done: `error.details.waiting_for` is `code`, `approval` (the code was typed before approving) or `organization_selection` (they approved without picking one). Relay the link again and run `next_steps[0].argv`. `CLI_LOGIN_CODE_INVALID` means the code was mistyped: ask again.
- Every command acts in the organization picked on the sign-in page (`data.organization`, `data.role`). `modem org switch --no-wait --json` is a new sign-in in which they pick another; finish it the same way. The sign-in it replaces is revoked.
- `modem integrations connect <slug> --no-wait --json` returns `connect_url` for an organization admin; `modem integrations connect <slug> --no-open --timeout 300 --json` waits until the integration list reports it connected.

## Profiles and telemetry

- A profile is a separate Modem deployment with its own sign-in. Use one only when the user names it: `--profile <name>` on the command, or `MODEM_PROFILE=<name>` in the environment. Either way every argv a result gives you (`resume_argv`, `next_steps[].argv`) already names the profile: run it exactly as given. `modem profile list --json` shows them; `modem status --json` carries `profile` when it is not `default`.
- The setup commands send Modem a small progress event each (step, CLI version, OS, coding agent, integration slug; never input, output, names or paths) and say so once on stderr. `MODEM_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off. Do not turn it off or on for the user unasked.

## Ask the Modem agent

`modem ask "<question>" --json` invokes the agent, waits, and returns `data.text`. Pass the user's question as written; do not add scope, filters or an output format they did not give. The agent sees only its own conversation, so add context it cannot know. A run spends agent credits.

- Follow up in the same conversation: `modem ask "<question>" --conversation <data.conversation_id>`.
- Exit `6` (`CLI_AGENT_RUN_PENDING`) means the run is still going: re-run `next_steps[0].argv` (`modem ask --conversation <id> --run <run_id>`). `error.details.cancel_argv` cancels it.
- `--no-wait` returns the ids at once. `--idempotency-key <key>` makes a retried start safe.

## MCP tools

`modem mcp tools --json` lists what the server offers this credential, each with an `effect`: `read`, `write` or `destructive`. `modem mcp describe <tool> --json` returns its `inputSchema`. `modem mcp call <tool> --input '<json>'` (or `@file`, or `-`) calls it.

- A `read` tool runs. A `write` or `destructive` tool is refused with `CLI_CONFIRMATION_REQUIRED` unless `--yes` is passed. Pass `--yes` only when the user asked for that change; run `--dry-run` first to validate the input without calling.
- Tool results are `data.structured_content` and `data.content`. A tool-level error is `CLI_MCP_TOOL_ERROR` with the tool's text in `error.message`.
- `modem mcp install --host <claude|cursor|codex> --scope <project|user>` registers the server URL in a coding agent's configuration (never a credential); `--scope` is required (Codex has `user` only). `modem mcp uninstall --host <host> --scope <scope>` reverses it and deletes the configuration file when nothing else is left in it. `modem mcp status --host <host>` reports both scopes under `data.installations` (`null` for a scope the host does not have); with `--scope` it reports that one. For Claude Code at user scope it runs `claude mcp add` and reports `data.ran_argv`; `state: "manual"` means nothing was run and `data.manual_argv` is the command to run (always, with `--print`); `state: "unconfirmed"` means Claude Code reported success but its configuration does not show the change, and `data.manual_argv` is the command that checks it.

## Resource commands (public API)

Command paths are noun-first: `modem <resource> <action>`. They are generated from the live public OpenAPI spec.

1. Discover in stages, only as deep as the task needs. `modem commands list` returns the resource index. `modem commands list <resource>` returns each action's summary, side-effect class, capabilities, and any `shortcuts`. Do not guess endpoint paths when a resource command exists.
2. Run `modem describe <resource> <action>` before constructing unfamiliar input. It returns the full contract for one operation, including `input_schema` and `output_schema`. Bound its output with `--jq`, for example `--jq '.data.input_schema'`. Shortcuts such as `topics unarchive` and `topics url` are not describable.
3. Supply body and query parameters as one JSON object through `--input '<json>'`, `--input @file.json`, or `--input -`. Path parameters stay positional. Send the exact OpenAPI request shape, including plural wrappers such as `{"companies":[...]}`; the CLI never wraps or unwraps a singular form. Use only option flags that discovery lists; do not guess flags such as `--sort`.
4. Before a mutation, run the same command with `--dry-run --format json`. A dry run validates offline and reports validation facts only: no resolved input, IDs, headers, body, or idempotency key. When it validates, run the reviewed mutation as a separate invocation.
5. For a batch mutation, judge success only by the `batch_summary` proof (see the reference).

## Catalog availability

`CLI_CATALOG_UNAVAILABLE` (retryable) means the CLI could not fetch the spec and had no usable cached copy. Retry with network access; `init`, `status`, `auth`, `org`, `profile`, `ask`, `mcp`, `skill`, `api`, `topics url`, and `--version` still work without a catalog. `MODEM_CATALOG_FILE=<path>` pins a local spec file for air-gapped or deterministic runs. Discovery `meta.catalog_source` reports `remote_openapi` or `local_file`.

An API operation the CLI cannot expose as a command is left out of the catalog instead of failing it. When `modem commands list` carries `meta.excluded_operations`, each entry names an operation that exists but has no generated command, with the `reason`; call it through `modem api METHOD path`.

## Pagination and output budgets

- List commands fetch one page by default. `--all` collects every page into one envelope; it cannot be combined with `--page`.
- `--format jsonl` streams all pages as raw records. It cannot be combined with `--all`, `--page`, page input, or `--jq`. Records may precede a failure, so always check the exit code before treating a stream as complete.
- `--jq '<expression>'` projects a successful envelope; jq receives the complete envelope and its stdout becomes the output. A jq failure returns `CLI_JQ_FAILED`, whose `error.details` carry `jq_exit_code` — or `termination` instead, when the run timed out or exceeded the output budget — plus a bounded `jq_stderr` excerpt whenever jq wrote any; read `jq_stderr` before rewriting the expression.
- Non-JSONL output above 40 KB moves to a mode-`0600` artifact file; the envelope returns its path, byte count, and SHA-256 under `data.artifact`. Before reading any artifact, follow the snapshot-verify-escape discipline in the reference — never print artifact bytes to a terminal or dump them into agent context.
- `--output-file <new-path>` writes successful output to an explicit new file; existing paths and symlink ancestors are refused.

## Safety

- The stored sign-in lives in `~/.modem/credentials.json`, or `~/.modem/profiles/<name>/credentials.json` for a named profile (mode `0600`). It is written only by `modem auth login`, renewed automatically, and sent only to the Modem deployment it was made against. Never place a token or key in `--header`, command output, logs, or committed files.
- Mutations receive automatic idempotency keys. When `error.details.request_outcome` is `unknown` or `applied`, run the same command with the same input and `--idempotency-key <error.details.idempotency_key>`; `error.message` says so too. The CLI does not repeat your command back, so keep it. An `applied` outcome means the request landed, so never retry it with a fresh key.
- Use `modem api METHOD path` only for a public endpoint that has no generated command, and dry-run it before raw mutations. Its `-d, --data` body is byte-oriented and unvalidated: a distinct escape hatch, not a substitute for `--input`.

## Topic links and archival

- `modem topics url <topicId> --org <slug> --json` returns the production dashboard URL without network access; `topics list`/`topics get` accept `--include-url --org <slug>`, adding `dashboard_url` to each topic. `MODEM_ORG_SLUG` can supply the slug. Links always pin to `https://app.modem.dev`.
- `modem topics archive <topicId> --reason '<reason>'` archives through the dedicated archive operation (`POST /topics/{topicId}/archive`), and `modem topics unarchive <topicId>` restores through the same operation; both support dry-run and idempotency. `--reason` is optional. `data` is the archive receipt `{ topicId, archived, archivedAt, archivedByUserId, archivedReason }`, not the full topic; read the topic with `topics get`. `topics archive` is a generated command, so it is describable and also accepts `--input` (not together with `--reason`). A catalog that predates the archive operation runs both commands through `topics update` instead and returns the full topic; `meta.operation_id` says which ran. The public list contract does not expose archived-topic filtering, so retain a topic ID before archiving.
- After a mutation that another writer may race, verify the final resource with `topics get`.

## Skill installation

`modem skill install --scope project --host <agents|claude|codex|cursor|gemini>` copies this skill into the current agent host, with a `.modem-skill.json` marker naming the CLI version that wrote it. `modem skill status --json` reports each target (`copied`, `outdated_copy`, `linked`, `stale_link`, `conflict` or `missing`) and `modem skill uninstall --scope <scope> --host <host>` removes the copy. After a CLI upgrade `modem status` lists an outdated copy under `next_steps`; run the same install command again to update it. The CLI replaces or removes only its own copy or link: a skill directory it did not write, a copy edited since, or a link elsewhere is refused and left alone. `--link` installs a link to the bundled directory instead; a link breaks when the package moves, as an `npx` cache does.

## Reference

Read [`references/command-contract.md`](references/command-contract.md) for output envelopes, exit codes, sign-in states, MCP semantics, partial-failure proofs, artifact handling, raw-API semantics, and recovery details. Read [`references/agent-setup.md`](references/agent-setup.md) to set Modem up for the first time.
