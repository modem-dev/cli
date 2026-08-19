---
name: modem-cli
description: Use the Modem CLI safely from an agent for public API discovery, validated reads and mutations, pagination, and recovery.
---

# Modem CLI

Use this skill when an agent needs to read or update Modem through the public API. The CLI is self-describing; command
schemas bundled with the installed CLI version are authoritative, while this file teaches the stable workflow.

Command paths use noun-first order: `modem <resource> <action>`. Use `modem <command path> --help` only for human-readable usage. Do not place `help` before or after a command path. Agents should use `modem commands list [resource]` and `modem describe <resource> [action]` for structured discovery.

## Workflow

1. Run `modem --version` before debugging local configuration.
2. Run `modem commands list [resource]` to discover stable command names and inspect the returned OpenAPI provenance and capability metadata. This discovery command emits JSON by default; do not add `--json` or `--format`. Do not guess endpoint paths when a resource command exists.
3. Run `modem describe <resource> <action> --input-only` before constructing unfamiliar input. Describe only generated commands returned by `modem commands list`; convenience shortcuts listed under `capabilities`, such as `topics archive`, are not describable. Use `modem commands list topics` to discover topic shortcuts. Omit the action only for single-operation root commands such as `identify` and `whoami`. Omit `--input-only` when output schema details are also needed; use `--compact` for names and capabilities only.
4. For generated commands, supply schema-backed body and query parameters as one JSON object through `--input '<json>'`, `--input @file.json`, or `--input -`; keep path parameters as positional arguments, and use only shortcut-specific options listed by discovery rather than guessing flags such as `--sort`. Prefer `@file` for large or sensitive payloads. Stdin and file input are capped at 16 MiB; file input must be a regular file, not a link, directory, pipe, device, or socket.
5. For mutations, run the same command with `--dry-run --format json` first. Dry runs validate and describe the request without authentication or network access. Successful dry runs intentionally provide facts rather than an execution recommendation; invoke the reviewed mutation separately. An ambiguous failure returns the same private input reference, organization ID, and idempotency key.
6. Treat every nonzero exit as part of the output contract. Normal failures are versioned envelopes on stdout without requiring an output flag; inspect `error.code`, `error.retryable`, `error.details`, `meta`, and optional `next_steps`. JSONL writes a later failure envelope to stderr after any records already emitted. Raw `modem api` preserves safe HTTP failure bytes on piped stdout, escapes terminal controls, and falls back to the standard envelope if the response reflects a known request secret. A CLI failure before any response also uses the standard envelope. A batch can return HTTP 200 but exit nonzero when individual rows failed; inspect `error.details.batch_summary` or its artifact and retry only the returned failed-item argv.
7. When a failure includes `next_steps[].argv`, treat it as an argument array and never join it into a shell string. Successful standard envelopes never contain `next_steps`; raw `modem api` output is outside that envelope contract and may include executable recovery.

## Pagination and output budgets

- List commands fetch one page by default and use the API's `page` / `limit` contract.
- Use `--all` when every result is required in one JSON success envelope. `--all` always begins at page 1 and cannot be combined with `--page`.
- Use `--format jsonl` to stream all list pages as raw records without an envelope. Do not combine JSONL with `--all`, `--page`, or a `page` field in `--input`; `--limit` controls only the request page size. A later failure leaves prior records on stdout, writes structured failure JSON to stderr, and exits nonzero, so always check the exit code before treating the stream as complete.
- Add `--jq '<expression>'` when only part of a successful envelope is needed, for example `--jq '.data[] | {id, title}'`. jq receives the complete envelope and its stdout becomes the command output. This is an explicit envelope escape hatch; command failures bypass jq unchanged. Do not combine jq with JSONL.
- Add `--include-url --org <slug>` to `topics list` or `topics get` when each result needs its production dashboard URL. `MODEM_ORG_SLUG` can supply the slug; links are always pinned to `https://app.modem.dev`.
- History endpoints expose `truncated`, returned count, and total count in envelope metadata when their non-paginated server limit hides records. Do not assume continuation beyond the API maximum.
- Use `--output-file <new-path>` for large results. Existing paths and detectable symlink/junction ancestors are refused; the final file is mode `0600` and never replaced or followed. Portable Node still has a documented concurrent same-user ancestor-rename race.
- One response is capped at 16 MiB in memory and all-pages JSON or JSONL at 64 MiB across pages, with 30-second header/idle-body deadlines and a five-minute total body deadline. Numeric `Retry-After` metadata is retained, but executable `sleep` guidance is emitted only through five minutes. Successful raw `GET`/`HEAD` output streams directly to `--output-file` up to 1 GiB, so large exports do not consume the in-memory budget or grow without a hard limit.
- Large JSON responses automatically move to the Modem cache artifact directory instead of flooding agent context. The success envelope returns the path, byte count, and SHA-256 under `data.artifact`. `modem artifact read` exposes `chunk.next_cursor`; continue with that cursor until `chunk.complete` is true. Raw artifact chunks use base64 with `encoding: "base64"`; JSON and JSONL chunks use UTF-8.
- jq runs before automatic or explicit artifact output. Artifact byte counts and hashes describe the exact transformed jq stdout, including multiple values.
- Raw `modem api` does not accept JSONL because it cannot infer a response envelope safely. Prefer a generated list command for item streaming. Raw dry-run stdout is shape-only: it reports the method, path/query/header counts, body byte count, a finite `json|form|text|other` body kind, and body/recovery SHA-256 values without echoing caller-supplied request text. Its executable argv points to a mode-`0600`, digest-bound request manifest whose exact body is stored in a separately bounded private sidecar, so never replace those references with payload text in logs or prompts. Execute generated recovery argv unchanged: its `--consume-replay` option attempts to remove cache-contained private artifacts only after successful response output, while request or output failure retains unexpired artifacts for retry. Do not add that option to caller-managed replay commands. Live raw requests fail before endpoint transport when reflected-response secret coverage would exceed its safety bounds or a sensitive named value is too short for safe substring redaction.

## Authentication and safety

- `modem auth login` is an interactive, manual flow. It opens `https://app.modem.dev/org/settings/api-keys?create=cli`; sign in if needed, use the prefilled `Modem CLI` name in the existing create-key dialog, choose an expiry, copy the key once, and paste it into the masked terminal prompt. The CLI verifies `GET /v1/whoami` before storing the key.
- `--no-open` prints the same production API-keys URL and still prompts for the pasted key. Never place a key in `--header`, command output, logs, or committed files.
- The only credential source is `~/.modem/credentials.json`, with exact JSON `{ "api_key": "modem_..." }`, directory mode `0700`, and file mode `0600`.
- Agents and CI cannot use interactive login. Automation must securely provision that exact credential file under `HOME`, then run `modem whoami --json` to verify the active credential and organization before work starts. Treat that result as the sole authentication status. On `CLI_AUTH_REQUIRED` or a 401, surface the missing credential to the operator; do not guess or solicit it through the agent session.
- Generated and raw mutations verify `GET /v1/whoami` automatically. Their recovery argv carries `--expected-org-id` and refuses another active organization. Local dry runs stay offline and therefore report tenant binding as unavailable until execution.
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
