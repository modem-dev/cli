# @modem-dev/cli

Agent-friendly command-line access to the [Modem](https://modem.dev) public API.

## Requirements

- Node.js 24 or newer
- A Modem organization with permission to create API keys

## Install

```bash
npm install --global @modem-dev/cli
```

Confirm the installed version:

```bash
modem --version
```

## Authenticate

```bash
modem auth login
```

Login opens `https://app.modem.dev/org/settings/api-keys?create=cli`. Sign in if needed; the existing create-key dialog opens with the name `Modem CLI`, where you choose an expiry, create the key, and copy it once. Return to the terminal and paste the key into the masked prompt. The CLI verifies it with `GET /v1/whoami` before replacing any existing credential. Pass `--no-open` to print that URL instead of opening a browser; it still prompts for the pasted key.

The only credential source is `~/.modem/credentials.json`, containing exactly `{ "api_key": "modem_..." }`. The directory is mode `0700` and the file is mode `0600`; this CLI does not use an OS keychain. An unavailable credential exits `2` with one `CLI_AUTH_REQUIRED` code and an `error.details.reason` (`missing`, `invalid`, `unreadable`, `insecure`, or `rejected` for a server 401); `modem auth login` recovery is offered only for the repairable reasons, and `modem auth logout` refuses to delete through an unsafe ancestor path. (Read-path filesystem checks — refusing a non-regular file, wrong owner, or group/other-readable mode, reported as `insecure` — are planned.)

Interactive login is intentionally unavailable to agents and CI. Automation must securely provision that exact file under `HOME`, then verify it before work begins:

```bash
modem whoami --json
```

`modem whoami` is the source of truth for the active credential and organization.

## Use the API

Discover the generated resource commands in stages, advancing only as far as the task needs:

```bash
modem commands list          # compact index: resources, summaries, action names
modem commands list topics   # one resource: each action's summary, side effect, capabilities, shortcuts
modem describe topics list   # full contract for one operation: command, summary, path parameters, schemas
```

Command paths use noun-first order: `modem <resource> <action>`. Append `--help` to an ordinary command path for human-readable usage, such as `modem topics --help` or `modem topics list --help`. Agents should use `commands` and `describe` for structured discovery rather than positional forms such as `modem help topics` or `modem topics help`.

Run resource commands with JSON input:

```bash
modem topics list --input '{"search":"billing","priorities":["high"]}'
modem companies create --input '{"companies":[{"domain":"acme.example","name":"Acme"}]}'
modem topics update <topic-id> --input '{"priority":"high"}'
```

`--input` is a schema-known JSON object that carries the exact OpenAPI request shape, including plural wrappers such as `companies`, `people`, and `identifications`. The CLI never wraps or unwraps a singular form, so batch endpoints take the array wrapper verbatim; run `modem describe <resource> <action>` when a shape is unfamiliar. This is distinct from the raw `modem api -d, --data` body below, which is byte-oriented and sent without schema validation or wrapping.

Use the system `jq` executable to transform a successful envelope directly:

```bash
modem topics list --jq '.data[] | {id, title}'
modem describe topics list --jq '.data.input_schema'
```

`--jq` is an explicit escape from the standard success envelope. Command failures keep the normal failure envelope unchanged. jq syntax or runtime failures return `CLI_JQ_FAILED`; a missing executable returns `CLI_JQ_NOT_FOUND`. jq cannot be combined with JSONL. Generated mutation dry runs return only non-sensitive validation facts (no resolved input, resource IDs, headers, request body, or idempotency key, and no minted key); they follow normal output rules, so `--output-file` and jq both apply to the dry-run receipt.

Request input from stdin or `@file` is capped at 16 MiB. File input must name a regular file; links, directories, pipes, devices, and sockets are refused.

Send a lower-level authenticated request when a generated command is not suitable:

```bash
modem api GET /topics --query limit=10
modem api POST /companies --data '{"companies":[{"domain":"acme.example","name":"Acme"}]}'
```

`modem api` is the raw escape hatch. Its `-d, --data` body (with the resolved bytes pinned by `--data-sha256`) is sent without schema validation or wrapping and is distinct from the schema-known `--input` above. A body declared as `application/json` or `application/*+json` must still contain valid JSON. Operation IDs remain discovery and schema identities only — there is no operation-ID execution form — and shell completions are not generated.

Normal commands return `{ "protocol_version": "1", "ok": true, "data": ..., "meta": ... }`: compact JSON for pipes and pretty JSON for interactive terminals. `commands list` and `describe` emit the same envelope without requiring an output flag. Successful output never contains `next_steps`; transport, pagination, operation, and provenance facts live in `meta`. Raw API responses, JSONL records, help, version output, and byte-faithful files remain native output. Raw API dry runs are shape-only: stdout contains the method, path/query/header counts, body byte count, a finite `json|form|text|other` body kind, and body SHA-256. They never echo caller-supplied request paths, query entries, headers, content types, idempotency keys, or bodies, and they create no recovery artifacts. Ambiguous live mutation failures preserve exact requests in separate mode-`0600`, digest-bound replay artifacts and bind retry commands to the organization returned by `GET /v1/whoami`.

Successful commands keep status, request ID, pagination, retry, and warning facts in envelope `meta` instead of printing informational stderr. Normal failures use the same versioned protocol without requiring an output flag: `{ "protocol_version": "1", "ok": false, "data": null, "error": { "code": ..., "message": ..., "retryable": false, "details": {} }, "meta": {} }`. They write only to stdout and exit nonzero; deterministic recovery appears only when available as the one-element `next_steps` array, whose command is `next_steps[0].argv`. If the complete failure envelope exceeds the output budget, the emitted response remains `ok: false` with `data: null` and places an automatic artifact receipt under `error.details.artifact`. JSONL keeps record-only stdout by writing a later failure envelope to stderr. A raw `modem api` HTTP failure writes exact response bytes to redirected or piped stdout and exits nonzero. Interactive terminals escape control bytes, and a response that reflects a known request secret fails closed with the safe standard envelope. Failures before any HTTP response also use the standard envelope.

For incremental list processing, `--format jsonl` streams every page as one compact resource record per line. It cannot be combined with `--all`, `--page`, or a `page` field in `--input`; use `--limit` only to tune the request page size. If a later page fails, prior records remain on stdout, structured failure JSON is written to stderr, and the process exits nonzero. Always check the exit code before treating a JSONL stream as complete. JSONL never spills automatically; an explicit `--output-file` is written atomically and returns a normal JSON artifact receipt.

Responses are capped at 16 MiB in memory and all-pages JSON or JSONL at 64 MiB across pages, with 30-second header/body-idle deadlines and a five-minute total body deadline. Bounded `Retry-After` metadata is retained in `meta`; the CLI never emits `sleep` as a recovery command. Non-JSONL output above 40 KB spills automatically to a content-addressed, mode-`0600` cache artifact. The standard success envelope returns its resolved absolute path, format, byte count, and SHA-256 under `data.artifact`, with `meta.externalized: true`. Without `--jq`, the artifact contains the complete would-be envelope; with `--jq`, its bytes and digest describe the exact transformed stdout. Before reading an artifact, copy it to a private temporary snapshot and verify that snapshot's byte count and SHA-256 against the receipt. Parse only the verified snapshot. Render JSON with ASCII escaping, such as `jq -a '.data' "$artifact_snapshot"`; render bounded text as an escaped JSON string with `head -c 8192 "$artifact_snapshot" | jq -Rsa .`; inspect arbitrary raw bytes with `od -An -tx1 -N4096 "$artifact_snapshot"`. Never print artifact bytes directly to a terminal.

Use `--output-file <new-path>` for an explicit destination. Relative paths resolve from the current working directory, receipts always return the resolved absolute path, and explicit files return the same receipt shape with `automatic: false`. Raw `GET`/`HEAD` exports up to 1 GiB stream through a temporary mode-`0600` file and appear at the destination only after completion. Run `modem --help` for the complete command list.

## Install the bundled agent skill

The package includes a Modem CLI skill for agents that discover filesystem-installed skills:

```bash
modem skill install --scope user --link
modem skill status --json
```

Use `--host claude`, `--host codex`, `--host cursor`, or `--host gemini` when targeting a host other than the default `.agents` directory.

## Log out and revoke

```bash
modem auth logout
```

Logout removes the local credential file only. Revoke the server-side key from the dashboard API-keys page the command prints.

## Publishing

```bash
pnpm run verify:pack   # packs, installs into an empty production consumer, and runs the installed CLI
pnpm run release
```

The package uses concrete registry versions, so either pnpm or npm can publish it without package-manager-specific protocol rewriting.

## Updating the OpenAPI command catalog

The committed `openapi/openapi.json` file is the CLI's public source of truth. To refresh it, obtain a reviewed public
OpenAPI export from the API maintainers, preserve its generated formatting, and inspect every description for private
implementation or rollout details before committing it:

```bash
# Replace openapi/openapi.json with the reviewed public export, then validate it:
pnpm test
```
