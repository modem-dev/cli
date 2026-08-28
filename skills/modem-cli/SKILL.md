---
name: modem-cli
description: Use the Modem CLI safely from an agent for public API discovery, validated reads and mutations, pagination, and recovery.
---

# Modem CLI

Use this skill when an agent reads or updates Modem through the public API. The CLI is self-describing: it resolves its command catalog from the live public OpenAPI spec at startup, from a disk cache that keeps serving for up to 24 hours across failures, or from an explicitly pinned file, so discovery output can briefly lag the live API. This file teaches the stable workflow; [`references/command-contract.md`](references/command-contract.md) holds the full output, exit-code, artifact, and recovery contract.

Command paths are noun-first: `modem <resource> <action>`. Discover with `modem commands list [resource]` and `modem describe <resource> [action]`. Append `--help` to a command path only for human-readable usage; positional `help` is not supported.

## Workflow

1. Run `modem whoami --json` once before authenticated work. It is the sole authentication status check. On `CLI_AUTH_REQUIRED` (exit `2`), read `error.details.reason` and surface it to the operator; never solicit the credential through the agent session.
2. Discover in stages, only as deep as the task needs. `modem commands list` returns the resource index. `modem commands list <resource>` returns each action's summary, side-effect class, capabilities, and any `shortcuts`. Both emit JSON by default. Do not guess endpoint paths when a resource command exists.
3. Run `modem describe <resource> <action>` before constructing unfamiliar input. It returns the full contract for one operation, including `input_schema` and `output_schema`. Bound its output with `--jq`, for example `--jq '.data.input_schema'`. Shortcuts such as `topics archive` are not describable.
4. Supply body and query parameters as one JSON object through `--input '<json>'`, `--input @file.json`, or `--input -`. Path parameters stay positional. Send the exact OpenAPI request shape, including plural wrappers such as `{"companies":[...]}`; the CLI never wraps or unwraps a singular form. Use only option flags that discovery lists — do not guess flags such as `--sort`.
5. Before a mutation, run the same command with `--dry-run --format json`. A dry run validates offline and reports validation facts only — no resolved input, IDs, headers, body, or idempotency key. When it validates, run the reviewed mutation as a separate invocation.
6. Treat every nonzero exit as structured output, not noise. Failures are versioned envelopes on stdout; read `error.code`, `error.retryable`, `error.details`, and `next_steps`. For a batch mutation, judge success only by the `batch_summary` proof (see the reference).
7. When a failure carries `next_steps[0].argv`, execute it once as an argument array — never join it into a shell string — then evaluate the new result before continuing.

## Catalog availability

`CLI_CATALOG_UNAVAILABLE` (retryable) means the CLI could not fetch the spec and had no usable cached copy. Retry with network access; `auth`, `skill`, `api`, `topics url`, and `--version` still work without a catalog. `MODEM_CATALOG_FILE=<path>` pins a local spec file for air-gapped or deterministic runs. Discovery `meta.catalog_source` reports `remote_openapi` or `local_file`.

## Pagination and output budgets

- List commands fetch one page by default. `--all` collects every page into one envelope; it cannot be combined with `--page`.
- `--format jsonl` streams all pages as raw records. It cannot be combined with `--all`, `--page`, page input, or `--jq`. Records may precede a failure, so always check the exit code before treating a stream as complete.
- `--jq '<expression>'` projects a successful envelope; jq receives the complete envelope and its stdout becomes the output. A jq failure returns `CLI_JQ_FAILED`, whose `error.details` carry `jq_exit_code` — or `termination` instead, when the run timed out or exceeded the output budget — plus a bounded `jq_stderr` excerpt whenever jq wrote any; read `jq_stderr` before rewriting the expression.
- Non-JSONL output above 40 KB moves to a mode-`0600` artifact file; the envelope returns its path, byte count, and SHA-256 under `data.artifact`. Before reading any artifact, follow the snapshot-verify-escape discipline in the reference — never print artifact bytes to a terminal or dump them into agent context.
- `--output-file <new-path>` writes successful output to an explicit new file; existing paths and symlink ancestors are refused.

## Authentication and safety

- The only credential source is `~/.modem/credentials.json` (`{ "api_key": "modem_..." }`, directory `0700`, file `0600`). `modem auth login` is interactive and manual; agents and CI must securely provision the file, then verify with `modem whoami --json`.
- Never place a key in `--header`, command output, logs, or committed files.
- Mutations verify `GET /v1/whoami` automatically and receive automatic idempotency keys. After an ambiguous result, execute the returned recovery argv, which preserves the exact key; an `applied` outcome means the request landed, so do not mint a fresh key.
- Use `modem api METHOD path` only for a public endpoint that has no generated command, and dry-run it before raw mutations. Its `-d, --data` body is byte-oriented and unvalidated — a distinct escape hatch, not a substitute for `--input`.

## Topic links and archival

- `modem topics url <topicId> --org <slug> --json` returns the production dashboard URL without network access; `topics list`/`topics get` accept `--include-url --org <slug>`, adding `dashboard_url` to each topic. `MODEM_ORG_SLUG` can supply the slug. Links always pin to `https://app.modem.dev`.
- `modem topics archive <topicId> --reason '<reason>'` and `topics unarchive` are shortcuts over the canonical `topics update`; both support dry-run and idempotency. The public list contract does not expose archived-topic filtering, so retain a topic ID before archiving.
- After a mutation that another writer may race, verify the final resource with `topics get`.

## Skill installation

`modem skill install --scope project --host <agents|claude|codex|cursor|gemini> --link` installs this skill into the current agent host; `modem skill status --json` reports the portable targets. After a CLI upgrade moves the package, remove the stale link yourself and install again — the CLI refuses to replace stale links.

## Reference

Read [`references/command-contract.md`](references/command-contract.md) for output envelopes, exit codes, partial-failure proofs, artifact handling, raw-API semantics, and recovery details.
