---
name: modem-cli
description: Use the Modem CLI safely from an agent for public API discovery, validated reads and mutations, pagination, and recovery.
---

# Modem CLI

Use this skill when an agent needs to read or update Modem through the public API. The CLI is self-describing; command
schemas bundled with the installed CLI version are authoritative, while this file teaches the stable workflow.

Command paths use noun-first order: `modem <resource> <action>`. Use `modem <command path> --help` only for human-readable usage. Do not place `help` before or after a command path. Agents should use `modem commands list [resource]` and `modem describe <resource> [action]` for structured discovery, advancing through the levels only as far as the task needs.

## Workflow

1. Run `modem --version` before debugging local configuration.
2. Discover in stages. Run `modem commands list` for the compact resource index: each entry has a resource name, a short summary, and its action names. Then run `modem commands list <resource>` for the action-selection facts of one resource: each action's summary, side-effect class, and capabilities, plus any client-side or canonical-backed shortcuts under `shortcuts`. Describe only generated actions; shortcuts such as `topics archive` are not describable. Both levels emit JSON by default; do not add `--json` or `--format`. Do not guess endpoint paths when a resource command exists.
3. Run `modem describe <resource> <action>` before constructing unfamiliar input. `describe` returns the full contract for exactly one operation: `command`, `summary`, `path_parameters`, `input_required`, `input_schema`, and `output_schema`, plus a `jsonl` stream contract for paginated reads; envelope `meta` carries the operation id and the bundled `schema_version`. Omit the action only for single-operation root commands such as `identify` and `whoami`. To read only part of a description, use the shared `--jq` projection, for example `--jq '.data.input_schema'`.
4. For generated commands, supply schema-backed body and query parameters as one JSON object through `--input '<json>'`, `--input @file.json`, or `--input -`; keep path parameters as positional arguments, and use only shortcut-specific options listed by discovery rather than guessing flags such as `--sort`. Prefer `@file` for large or sensitive payloads. Stdin and file input are capped at 16 MiB; file input must be a regular file, not a link, directory, pipe, device, or socket.
5. For mutations, run the same command with `--dry-run --format json` first. Dry runs validate and describe the request without authentication or network access. Successful dry runs provide facts rather than an execution recommendation; invoke the reviewed mutation separately.
6. Treat every nonzero exit as part of the output contract. Normal failures are versioned envelopes on stdout without requiring an output flag; inspect `error.code`, `error.retryable`, `error.details`, `meta`, and optional `next_steps`. JSONL writes a later failure envelope to stderr after any records already emitted. Raw `modem api` preserves safe HTTP failure bytes on piped stdout, escapes terminal controls, and falls back to the standard envelope if the response reflects a known request secret. A CLI failure before any response also uses the standard envelope. A batch can return HTTP 200 but exit nonzero when individual rows failed; inspect `error.details.batch_summary`. Failed-only retry is emitted only when the API provides structured row retryability and exact request/result binding.
7. A failure may include exactly one recovery command as `next_steps[0].argv`. Treat it as an argument array, never join it into a shell string, execute it once, and evaluate the new result before continuing. `retryable: true` does not guarantee a recovery command. Successful output, including raw receipts and dry runs, never contains `next_steps`.

## Pagination and output budgets

- List commands fetch one page by default and use the API's `page` / `limit` contract.
- Use `--all` when every result is required in one JSON success envelope. `--all` always begins at page 1 and cannot be combined with `--page`.
- Use `--format jsonl` to stream all list pages as raw records without an envelope. Do not combine JSONL with `--all`, `--page`, or a `page` field in `--input`; `--limit` controls only the request page size. A later failure leaves prior records on stdout, writes structured failure JSON to stderr, and exits nonzero, so always check the exit code before treating the stream as complete.
- Add `--jq '<expression>'` when only part of a successful envelope is needed, for example `--jq '.data[] | {id, title}'`. jq receives the complete envelope and its stdout becomes the command output. This is an explicit envelope escape hatch; command failures bypass jq unchanged. Do not combine jq with JSONL.
- Add `--include-url --org <slug>` to `topics list` or `topics get` when each result needs its production dashboard URL. `MODEM_ORG_SLUG` can supply the slug; links are always pinned to `https://app.modem.dev`.
- History endpoints expose `truncated`, returned count, and total count in envelope metadata when their non-paginated server limit hides records. Do not assume continuation beyond the API maximum.
- Use `--output-file <new-path>` for an explicit destination. Relative paths resolve from the current working directory, and receipts return the resolved absolute path under `data.artifact` with `automatic: false`. Existing paths and detectable symlink/junction ancestors are refused; the final file is mode `0600` and never replaced or followed. Portable Node still has a documented concurrent same-user ancestor-rename race.
- One response is capped at 16 MiB in memory and all-pages JSON or JSONL at 64 MiB across pages, with 30-second header/idle-body deadlines and a five-minute total body deadline. Bounded `Retry-After` metadata is retained, but the CLI never emits `sleep` as recovery. Successful raw `GET`/`HEAD` output streams through a temporary mode-`0600` file and publishes atomically to `--output-file` up to 1 GiB, so large exports do not consume the in-memory budget or grow without a hard limit.
- Non-JSONL output above 40 KB automatically moves to a content-addressed, mode-`0600` file in the Modem cache artifact directory. The standard success envelope returns its resolved absolute path, format, byte count, and SHA-256 under `data.artifact`, with `automatic: true` and `meta.externalized: true`. Without jq, the artifact contains the complete would-be envelope. jq runs before automatic or explicit output, so receipt byte counts and hashes describe its exact stdout, including multiple values.
- Before reading any artifact, copy `data.artifact.path` or `error.details.artifact.path` to a private mode-`0600` temporary snapshot. Verify the snapshot's `wc -c` byte count and `shasum -a 256` digest against the receipt, then parse only that snapshot. Render JSON with ASCII escaping, for example `jq -a '.data[] | {id, title}' "$artifact_snapshot"`. Render bounded text as an escaped JSON string with `head -c 8192 "$artifact_snapshot" | jq -Rsa .`; inspect arbitrary raw bytes with `od -An -tx1 -N4096 "$artifact_snapshot"`. Never print artifact bytes directly to a terminal or dump an entire artifact into agent context. Artifacts may contain raw API and custom-field data, so never upload or commit them blindly.
- An oversized failure remains a failure envelope with `ok: false` and `data: null`; its automatic receipt is under `error.details.artifact`. `--output-file` is only for successful output and is not written on failure.
- Raw `modem api` does not accept JSONL because it cannot infer a response envelope safely. Prefer a generated list command for item streaming. Raw dry-run stdout is shape-only: it reports the method, path/query/header counts, body byte count, a finite `json|form|text|other` body kind, and body SHA-256 without echoing caller-supplied request text. It creates no replay files, automatic idempotency material, or `next_steps`. A qualifying ambiguous live mutation failure stores a mode-`0600`, digest-bound request manifest and body sidecar; execute its returned retry argv unchanged. Its `--consume-replay` option attempts to remove cache-contained private artifacts only after successful response output, while request or output failure retains unexpired artifacts for retry. Do not add that option to caller-managed replay commands. Live raw requests fail before endpoint transport when reflected-response secret coverage would exceed its safety bounds or a sensitive named value is too short for safe substring redaction.

## Authentication and safety

- `modem auth login` is an interactive, manual flow. It opens `https://app.modem.dev/org/settings/api-keys?create=cli`; sign in if needed, use the prefilled `Modem CLI` name in the existing create-key dialog, choose an expiry, copy the key once, and paste it into the masked terminal prompt. The CLI verifies `GET /v1/whoami` before storing the key.
- `--no-open` prints the same production API-keys URL and still prompts for the pasted key. Never place a key in `--header`, command output, logs, or committed files.
- The only credential source is `~/.modem/credentials.json`, with exact JSON `{ "api_key": "modem_..." }`, directory mode `0700`, and file mode `0600`.
- Agents and CI cannot use interactive login. Automation must securely provision that exact credential file under `HOME`, then run `modem whoami --json` to verify the active credential and organization before work starts. Treat that result as the sole authentication status. On `CLI_AUTH_REQUIRED` or a 401, surface the missing credential to the operator; do not guess or solicit it through the agent session.
- Generated and raw mutations verify `GET /v1/whoami` automatically. Their recovery argv carries `--expected-org-id` and refuses another active organization. Generated-command dry runs stay offline and report tenant binding as unavailable until execution.
- Mutations receive automatic idempotency keys. Execute the returned argv after an ambiguous result; it preserves the private input reference and exact key. A post-send output failure reports an `applied` outcome rather than inviting a fresh-key duplicate. When a raw mutation explicitly uses `--no-idempotency`, failures provide no executable retry or replay action. Replaying a successful key can return an older cached response, so `GET` the resource when current state matters.
- Valid JSON errors are decoded before redaction. Opaque or malformed error bodies are omitted and represented by metadata plus SHA-256; do not ask the CLI to echo them into agent context.
- Use `modem api METHOD path` only as an escape hatch for a public endpoint that has not reached the generated resource catalog, and run it with `--dry-run` before raw mutations.

## Topic links and archival

- Use `modem topics url <topicId> --org <slug> --json` to return a production dashboard URL without network access. The CLI prints links for the caller to present or open; it never launches a browser.
- Topic links always use `https://app.modem.dev/{orgSlug}/topics/{topicId}`. There is no localhost, preview-host, or arbitrary dashboard-host override.
- `modem topics archive <topicId> --reason '<reason>'` and `modem topics unarchive <topicId>` are convenience commands over the canonical `topics update` PATCH operation; both support dry-run and idempotency.
- The current public list contract does not expose archived-topic filtering, so retain a topic ID before archiving when later retrieval may be necessary.
- Verify the final resource with `topics get` after a mutation when another writer may have changed it.

## Skill installation

Use `modem skill install --scope project --host <agents|claude|codex|cursor|gemini> --link` to install the bundled skill into the current agent host. `modem skill status --json` reports the portable `.agents` targets.

After a CLI upgrade moves the package, remove any stale link yourself and run the install again. The CLI refuses to replace stale links or non-link content because a portable check-then-unlink repair can delete a concurrently substituted file.

## Reference

Read `references/command-contract.md` for output envelopes, exit codes, partial failures, artifacts, and recovery semantics.
