# Modem CLI command contract

## Authentication

The only credential source is `~/.modem/credentials.json`. Its exact schema is `{ "api_key": "modem_..." }`, with no version, expiry, or base-URL metadata. The credential directory is mode `0700` and the file is mode `0600`. Every unavailable-authentication state uses one public `CLI_AUTH_REQUIRED` code (exit `2`) with an `error.details.reason` of `missing`, `invalid`, `unreadable`, `insecure`, `unprotected`, or `rejected` (a normal-command server 401). The exact `modem auth login` recovery is offered only for states it can safely repair — `missing`, `invalid`, `unprotected`, and `rejected`; `unreadable` and `insecure` paths name the reason without executable recovery. (`insecure` names a credential path that was refused rather than read: a symlinked or non-regular leaf, which the bounded no-follow read rejects at the open, or a file owned by another user — no login can turn that into your file. `unprotected` names your own credential left group- or world-readable; login repairs it by rewriting through a mode-0600 staging file and a rename.) A 401 names its `reason` beside the response's usual redacted body facts rather than replacing them, and a server body can never redefine the reason. Production URLs are fixed: the API root is `https://api.modem.dev/v1` and the dashboard origin is `https://app.modem.dev`.

`modem auth login` is interactive and manual. It opens `https://app.modem.dev/org/settings/api-keys?create=cli`, where the existing create-key dialog is opened with the name `Modem CLI`. The user signs in if needed, chooses an expiry, creates and copies the key once, then pastes it into the CLI's masked terminal prompt. The CLI verifies the key with `GET /v1/whoami` before replacing the stored credential, so an invalid key, network failure, or cancelled prompt stores nothing. `--no-open` only suppresses browser launch: it prints the same URL and still prompts for the key. Agents and CI cannot run this interactive flow; automation securely provisions the exact credential file under `HOME`, then runs `modem whoami --json` to verify it.

`modem auth logout` deletes only the local file and prints the production dashboard API-keys page for server-side revocation. It refuses to delete through a symlinked or otherwise unsafe ancestor path, so logout cannot be redirected outside the trusted credential path. `modem whoami` is the sole authentication status check. It reports the organization behind the active credential and never returns secret material or anything identifying the credential itself.

## Catalog resolution

The CLI ships no OpenAPI spec. At startup it resolves the live public spec from `https://api.modem.dev/v1/openapi.json` with a per-user disk cache: a cache younger than five minutes serves without the network, a stale cache revalidates conditionally, and fetch failures serve the cached copy only inside the endpoint's 24-hour `stale-while-revalidate` window. When nothing resolves, generated commands and discovery fail with one stable, retryable `CLI_CATALOG_UNAVAILABLE` code while `auth`, `skill`, `api`, `topics url` (which derives its link locally), and `--version` keep working. `MODEM_CATALOG_FILE=<path>` pins a local spec file, bypassing the network and cache; a pin that cannot be read fails loudly with `CLI_CATALOG_FILE_INVALID` (exit `3`, not retryable — the path is caller configuration, so retrying changes nothing), and one whose contents do not validate fails with `CLI_CATALOG_INVALID`. Discovery `meta.catalog_source` is `remote_openapi` or `local_file`.

## Discovery

Discovery is staged and unauthenticated. `modem commands list` returns a compact resource index: each resource with a short summary and its action names. `modem commands list <resource>` returns the action-selection facts for one resource: each action's summary, side-effect class, and capabilities, plus a `shortcuts` array for resources that expose client-side or canonical-backed shortcuts. `modem describe <resource> <action>` returns the full contract for exactly one operation — `command`, `summary`, `path_parameters`, `input_required`, `input_schema`, and `output_schema`, plus a `jsonl` stream contract for paginated reads — with the operation id and the active catalog's `schema_version` in envelope `meta`. Omit the action only for single-operation root commands such as `identify` and `whoami`. The active spec artifact's exact SHA-256 stays an internal detail and is not part of normal discovery output. `describe` has no compact or input-only modes; use the shared `--jq '.data.input_schema'` projection to bound its output. Human-readable usage always appends `--help` to the ordinary command path, for example `modem topics --help` or `modem topics list --help`; positional `help` pseudo-commands are not supported.

## Input

Resource commands accept one JSON object through `--input`. GET input becomes query parameters; mutation input becomes the JSON request body. Positional resource IDs are URL-encoded path parameters. Explicit `--page` and `--limit` cannot duplicate fields inside `--input`. Stdin and `@file` request input are capped at 16 MiB; file input must be a regular file, so links, directories, pipes, devices, and sockets are refused. Recovery argv binds mutable input with `--input-sha256`; execution refuses a file whose bytes changed after review.

`--input` carries the exact OpenAPI request shape, including plural wrappers such as `companies`, `people`, and `identifications`; the CLI performs no singular wrapping or unwrapping, so a batch create sends `{"companies":[...]}` verbatim. The catalog topic-list schema still carries the semantic-search fields, but the capability is not yet supported: `embeddingSearch`, `minSimilarity`, and a `similarity` sort are rejected locally with a stable `CLI_CAPABILITY_UNAVAILABLE` error before authentication or any network access. Each operation's pagination defaults, minimums, maximums, help text, and validation come from its catalog schema, not shared constants. Generated `--input`/`--input-sha256` (a schema-known object destined for query or body) stays distinct from the raw `modem api -d, --data`/`--data-sha256` request body, which is byte-oriented and transmitted without schema validation or wrapping. Operation IDs are discovery and schema identities only; the CLI has no operation-ID execution grammar and does not generate shell completions.

Standard success-envelope commands accept `--jq <expression>`. The system jq executable receives the complete envelope, and its exact stdout replaces the envelope. Invoke jq projection only on success: command failures bypass it unchanged, while missing jq and jq execution failures produce standard `CLI_JQ_NOT_FOUND` and `CLI_JQ_FAILED` envelopes. `CLI_JQ_FAILED` carries `jq_exit_code` in `error.details` — replaced by `termination` when the run was killed for exceeding its time or output budget rather than exiting on its own — plus a bounded, control-escaped `jq_stderr` excerpt whenever jq wrote any stderr at all, so read `jq_stderr` before rewriting the expression. jq runs directly without a shell and cannot be combined with JSONL.

## Topic dashboard URLs

`modem topics url <topicId> --org <slug>` returns the canonical production topic URL in the standard success envelope without authentication or an API request. `MODEM_ORG_SLUG` is the only configuration fallback. The CLI never launches a browser; the caller decides whether to present or open the returned URL.

`topics list` and `topics get` accept `--include-url`; each returned topic gains `dashboard_url`, including projected and JSONL output. Every URL is pinned to `https://app.modem.dev/{orgSlug}/topics/{topicId}`. The CLI intentionally provides no localhost, preview, or arbitrary dashboard-host override.

## Success output

Normal commands emit compact JSON to pipes and pretty JSON to interactive terminals. `data` and `meta` are always present; commands with no primary result use `data: null`. Transport, pagination, operation, warning, and provenance facts live in `meta`. Successful envelopes never include `next_steps`:

```json
{
    "protocol_version": "1",
    "ok": true,
    "data": {
        "artifact": {
            "path": "/absolute/path",
            "format": "json",
            "byte_count": 45678,
            "sha256": "…",
            "automatic": true
        }
    },
    "meta": {
        "externalized": true,
        "operation_id": "topics.list",
        "status": 200,
        "pagination": { "total_count": 123, "page": 1, "limit": 100, "pages_fetched": 2, "complete": true }
    }
}
```

Successful commands do not print informational stderr. Status, request ID, pagination, retry, and warning facts stay in envelope `meta`. Raw API response bodies, JSONL records, help, version output, and byte-faithful files stay outside the success envelope. Non-JSONL output above 40 KB spills automatically to a content-addressed, mode-`0600` file in Modem's secure cache artifact directory. The standard success envelope returns the resolved absolute path, format, byte count, and SHA-256 under `data.artifact`, with `automatic: true` and `meta.externalized: true`.

Treat the receipt path as mutable input. Before parsing an artifact, copy it to a private temporary snapshot and verify the snapshot against both receipt fields:

```bash
umask 077
artifact_snapshot="$(mktemp "${TMPDIR:-/tmp}/modem-artifact.XXXXXX")"
trap 'rm -f "$artifact_snapshot"' EXIT
cp "$artifact_path" "$artifact_snapshot"
test "$(wc -c < "$artifact_snapshot" | tr -d '[:space:]')" = "$artifact_byte_count"
test "$(shasum -a 256 "$artifact_snapshot" | awk '{print $1}')" = "$artifact_sha256"
```

Parse only the verified snapshot. Use ASCII-escaped JSON output such as `jq -a '.data' "$artifact_snapshot"`; do not use raw jq output for terminal inspection. Render bounded text as an escaped JSON string with `head -c 8192 "$artifact_snapshot" | jq -Rsa .`. Inspect arbitrary raw bytes with `od -An -tx1 -N4096 "$artifact_snapshot"`. Never print artifact bytes directly to a terminal.

Without jq, an automatic artifact contains the complete would-be success envelope. jq runs after that envelope is built and before output budget checks. Inline output, explicit files, and automatic artifacts preserve jq stdout exactly, including multiple values or no output. Artifact receipt byte counts and SHA-256 hashes describe those transformed bytes; the receipt itself remains a standard success envelope and is not projected again. Artifact receipts never include successful `next_steps`. Generated mutation dry runs follow these same output rules, so `--output-file` and jq both apply to the dry-run receipt.

An explicit `--output-file` contains the complete would-be output and returns the same receipt shape with `automatic: false` and `meta.externalized: true`. Relative destinations resolve from the command's current working directory, absolute destinations are used as supplied, and receipts always expose the resolved absolute path. Output files are mode `0600`, use atomic hard-link publication, never replace existing files, refuse detectable symlink/junction ancestors, and do not follow the final leaf. A destination filesystem without hard-link support fails closed rather than exposing a partial file. Portable Node cannot close a concurrent same-user ancestor-rename race; the CLI documents that residual TOCTOU instead of claiming race-free containment.

`--format jsonl` is available only for generated paginated list commands and implicitly fetches every page. It emits one compact resource record per stdout line with no success envelope or metadata records. JSONL cannot be combined with `--all`, `--page`, or page input; `--limit` remains the per-request page size. Empty results emit no stdout bytes and exit zero. A later-page failure preserves records already written to stdout, writes structured failure JSON to stderr, and exits nonzero. JSONL never creates an automatic artifact. With an explicit `--output-file`, the CLI buffers within the all-pages safety limit, atomically writes the complete JSONL file only after every page succeeds, and returns a normal JSON success receipt on stdout.

One response is limited to 16 MiB in memory, all-pages JSON or JSONL is limited to 64 MiB across pages, header/body-idle deadlines are 30 seconds, and the total response-body deadline is five minutes. `Retry-After` remains visible as bounded metadata; the CLI never emits `sleep` as a recovery command. A successful raw `GET`/`HEAD` with `--output-file` streams up to 1 GiB through a temporary mode-`0600` file, publishes it atomically at the destination, and returns a `format: "raw"` digest receipt. Overflow or timeout removes the temporary file and leaves the destination absent.

## Failure output

Normal failures use the versioned envelope by default, write it only to stdout, and exit nonzero:

```json
{
    "protocol_version": "1",
    "ok": false,
    "data": null,
    "error": {
        "code": "CLI_INPUT_VALIDATION_FAILED",
        "message": "…",
        "retryable": false,
        "details": {
            "field_issues": [{ "path": "/field", "message": "…", "code": "…" }]
        }
    },
    "meta": {
        "status": 422,
        "request_id": "…",
        "retry_after": "…"
    },
    "next_steps": [{ "action": "inspect_command_schema", "argv": ["modem", "describe", "topics", "update"] }]
}
```

`retryable` means the identical request could succeed later without modification. `details` and `meta` are always present; `next_steps` is omitted unless deterministic recovery is available, and when present is a one-element array. Execute `next_steps[0].argv` once as an argument array and evaluate the new result before continuing. Exit codes are stable: `1` runtime/network/server or partial batch failure, `2` authentication, `3` usage/validation/client errors, `4` not found, and `5` rate limited. HTTP 501 is always non-retryable and never receives retry or replay guidance; transient 5xx and 429 retry handling is unchanged. Identical validation issues are deduplicated, and malformed `--input` JSON returns an exact `modem describe` recovery command. Valid JSON errors are decoded before exact-secret and credential-field redaction, so JSON escapes cannot bypass redaction. Non-object JSON diagnostics appear under `error.details.body`. Malformed or non-JSON error bodies are omitted and represented only by content type, byte count, and SHA-256. Interactive output pretty-prints the envelope and renders untrusted control bytes inert. JSONL failures use the same envelope on stderr so stdout remains record-only. A raw `modem api` HTTP failure writes exact response bytes to piped or redirected stdout and exits nonzero. Interactive output escapes control bytes, and a body that reflects a known request secret fails closed with the safe standard envelope. A CLI failure before any response also uses the standard envelope.

## Batch outcomes

Every recognized batch mutation carries one proof-oriented `batch_summary`: `outcome` (`complete`, `partial`, or `indeterminate`), `requested_count`, `confirmed_success_count`, `confirmed_failure_count`, and `unresolved_count`. `failed_identifiers` appears only for failures bound to exact request rows. A fully successful batch places the summary in `meta`:

```json
{
    "meta": {
        "batch_summary": {
            "outcome": "complete",
            "requested_count": 2,
            "confirmed_success_count": 2,
            "confirmed_failure_count": 0,
            "unresolved_count": 0
        }
    }
}
```

Batch endpoints may return HTTP 200 while individual rows fail. A partial failure uses the standard failure envelope (`ok: false`, `data: null`, nonzero exit) and places the summary and the full row results under `error.details.batch`:

```json
{
    "error": {
        "details": {
            "batch": {
                "summary": {
                    "outcome": "partial",
                    "requested_count": 2,
                    "confirmed_success_count": 1,
                    "confirmed_failure_count": 1,
                    "unresolved_count": 0,
                    "failed_identifiers": [{ "index": 1, "field": "companyId", "value": "42" }]
                },
                "results": [
                    { "companyId": "41", "success": true },
                    { "companyId": "42", "success": false }
                ]
            }
        }
    }
}
```

Overall partial-batch `retryable` is false, because retrying the identical full request would repeat already-successful rows. A failed-only retry command is emitted only when request/result cardinality and identifiers bind exactly and every selected failed row is explicitly marked retryable by a structured server contract; free-form row error strings are never parsed to infer retryability, so until the server supplies row retryability no failed-only retry is offered. Failed-only recovery is therefore omitted unless every selected row has structured server retryability and maps exactly to one request item.

Reordered, duplicate, missing, extra, or identifier-mismatched results fail with `CLI_BATCH_RESPONSE_INDETERMINATE`, whose `error.details.batch.summary` reports `outcome: "indeterminate"` with every requested row unresolved, `binding_reason` names why, and no rows or retry command are guessed. Safe count-only server facts, when present, live under `error.details.batch.reported`.

Merges and topic bulk update document no per-row results, so their documented count is the only proof of outcome. The count proves `outcome: "complete"` only when it equals the number of distinct requested rows: `mergedCount` against `sourceCompanyIds`, `sourcePersonIds`, or `sourceTopicIds`, and `updatedCount` against `topicIds`. A short, long, missing, or non-integer count proves nothing, so every requested row is reported unresolved under `CLI_BATCH_RESPONSE_INDETERMINATE` with `binding_reason` of `count_proof_mismatch` or `count_proof_absent` and the server's own counts under `error.details.batch.reported`. Nothing is inferred about which individual rows succeeded, and no retry command is offered. `identify` is not summarized at all: its documented rows carry neither a success signal nor a count, so P0 invents no outcome for it.

Oversized failures keep a small `ok: false` envelope on stdout, place an automatic artifact receipt in `error.details.artifact`, and store the full failure envelope in that artifact; when even that artifact cannot be written, the batch classification is preserved under `error.details.batch`. A partial failure never writes to an explicit success `--output-file` path.

## Mutation planning and retries

Generated-command dry runs return only non-sensitive validation facts in the standard success envelope — that the path and input shape, catalog OpenAPI schema, semantic CLI constraints, option conflicts, and bounded deterministic request construction all validated — without prescribing the next action. They expose no resolved input values, resource IDs, headers, request body, or idempotency key, mint no idempotency key, and create no recovery files or `next_steps`; `--output-file` writes the receipt through normal output rules, `--jq` receives the complete envelope, and JSONL is rejected. Raw `modem api --dry-run` output is stricter and shape-only: its public request metadata contains the method, path-segment/query-parameter/header counts, body byte count, a finite `json|form|text|other` body kind, and body SHA-256. It never emits caller-supplied request paths, query entries, header names or values, raw content types, idempotency keys, or body text, and it creates no recovery artifacts or `next_steps`. Unlike large-output artifacts, mutation replay artifacts preserve request inputs for recovery. A qualifying ambiguous live raw mutation failure stores its exact request in a mode-`0600`, digest-bound replay manifest and body sidecar. Its retry argv includes `--consume-replay`; after both the request and response output succeed, that option makes a best-effort removal of only manifest and body artifacts contained by Modem's replay cache without symlinked or junction ancestors. Request or output failure retains unexpired artifacts for retry. Successful manual `--replay-file` execution does not immediately remove its source unless consumption is explicit, and even explicit consumption does not remove files outside Modem's replay cache. Independently, replay-cache artifacts expire after 24 hours and are removed opportunistically. As with other portable containment checks, a concurrent same-user ancestor rename remains a documented residual race between validation and removal. Before a live raw request, the CLI collects conventional sensitive fields and distinctive request values needed to redact reflected responses; it refuses the endpoint request if complete bounded coverage is impossible or a sensitive named value is too short to replace safely.

Raw bodies declared as `application/json` or `application/*+json` must contain valid JSON in dry-run and live execution. Raw dry-run receipts always go to stdout; `--output-file` applies only to live raw responses. Idempotent raw mutations that exceed replayable path or query limits fail with `CLI_API_REQUEST_BOUNDS_EXCEEDED` before authentication.

Every automatic mutation replay manifest must already contain the idempotency key used by the original request. Replay fails locally when that key is absent rather than generating a new key that could duplicate an ambiguously applied mutation.

Before generated and raw mutations, the CLI calls `GET /v1/whoami`. Recovery argv includes `--expected-org-id`, and execution refuses a different active organization. Generated-command dry runs do not authenticate or fetch, so they report tenant binding as unavailable; the execution/retry step becomes organization-bound when the mutation command runs.

If a mutation fails before the CLI can know whether the server applied it, the failure preserves the same key and private input reference in a retry argv. A post-send output failure reports `request_outcome: "applied"` with that key instead of implying the mutation failed. A raw mutation run with `--no-idempotency` receives no executable retry or replay action after failure because repetition cannot be made safe. Reusing a key with different payload bytes is refused locally or rejected by the server; replaying the same successful request can return an older cached response, so fetch current state when it matters.

## Truncated history

History endpoints currently expose a bounded `limit` but no page or cursor. When `history.length < totalCount`, the CLI adds machine-visible truncation metadata without inventing a continuation. There is no honest continuation until the public API gains pagination.

Treat every `argv` as an argument vector. Do not join it into a shell command, because doing so reintroduces quoting and injection ambiguity.
