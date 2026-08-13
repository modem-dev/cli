# Modem CLI command contract

## Authentication

The only credential source is `~/.modem/credentials.json`. Its exact schema is `{ "api_key": "modem_..." }`, with no version, expiry, or base-URL metadata. The credential directory is mode `0700` and the file is mode `0600`. With no credential, commands exit `2` with `CLI_AUTH_REQUIRED`. Production URLs are fixed: the API root is `https://api.modem.dev/v1` and the dashboard origin is `https://app.modem.dev`.

`modem auth login` is interactive and manual. It opens `https://app.modem.dev/org/settings/api-keys?create=cli`, where the existing create-key dialog is opened with the name `Modem CLI`. The user signs in if needed, chooses an expiry, creates and copies the key once, then pastes it into the CLI's masked terminal prompt. The CLI verifies the key with `GET /v1/whoami` before replacing the stored credential, so an invalid key, network failure, or cancelled prompt stores nothing. `--no-open` only suppresses browser launch: it prints the same URL and still prompts for the key. Agents and CI cannot run this interactive flow; automation securely provisions the exact credential file under `HOME`, then runs `modem whoami --json` to verify it.

`modem auth logout` deletes only the local file and prints the production dashboard API-keys page for server-side revocation. `modem whoami` reports the organization behind the active credential and never returns secret material or anything identifying the credential itself.

## Discovery

`modem commands [resource]` is unauthenticated and returns an envelope containing generated command metadata, capabilities, and bundled OpenAPI provenance. `modem describe <resource> [action]` returns the exact bundled schemas and the same provenance; use `--input-only`, `--compact`, or `--fields` to bound discovery output. Regenerate the bundled artifact whenever the canonical public OpenAPI document changes.

## Input

Resource commands accept one JSON object through `--input`. GET input becomes query parameters; mutation input becomes the JSON request body. Positional resource IDs are URL-encoded path parameters. Explicit `--page` and `--limit` cannot duplicate fields inside `--input`.

Generated reads accept `--fields` for client-side projection after response validation. Paginated lists project each item while preserving `totalCount`, `page`, and `limit`; object reads project top-level fields.

## Topic dashboard URLs

`modem topics url <topicId> --org <slug>` prints the canonical production topic URL without authentication or an API request. `--json` returns `topic_id`, `organization_slug`, and `dashboard_url`. `MODEM_ORG_SLUG` is the only configuration fallback. The CLI never launches a browser; the caller decides whether to present or open the returned URL.

`topics list` and `topics get` accept `--include-url`; each returned topic gains `dashboard_url`, including projected and JSONL output. Every URL is pinned to `https://app.modem.dev/{orgSlug}/topics/{topicId}`. The CLI intentionally provides no localhost, preview, or arbitrary dashboard-host override.

## Success output

API payloads go to stdout. HTTP status, Request-Id, retry timing, pagination progress, and diagnostics go to stderr. Explicit output files and automatic artifacts return:

```json
{
    "path": "/absolute/path",
    "format": "json",
    "item_count": 123,
    "total_count": 123,
    "page": 1,
    "limit": 100,
    "pages_fetched": 2,
    "complete": true,
    "byte_count": 4567,
    "sha256": "…",
    "automatic": true,
    "next_steps": [
        {
            "action": "read_output_artifact",
            "argv": [
                "modem",
                "artifact",
                "read",
                "/absolute/path",
                "--max-bytes",
                "16384",
                "--cursor",
                "0",
                "--sha256",
                "…",
                "--format",
                "json"
            ]
        }
    ]
}
```

Artifact reads return bounded UTF-8 chunks with `next_cursor`, `complete`, and a continuation argv. Output files are mode `0600`, created atomically, and never replace existing files or follow symlinks.

## Failure output

With `--format json`, `--format jsonl`, or `--json`, failures use:

```json
{
    "ok": false,
    "error": {
        "code": "CLI_INPUT_VALIDATION_FAILED",
        "message": "…",
        "exit_code": 3,
        "status": 422,
        "request_id": "…",
        "retry_after": "…",
        "field_issues": [{ "path": "/field", "message": "…", "code": "…" }]
    },
    "next_steps": [{ "action": "inspect_command_schema", "argv": ["modem", "describe", "topics", "update"] }]
}
```

Exit codes are stable: `1` runtime/network/server or partial batch failure, `2` authentication, `3` usage/validation/client errors, `4` not found, and `5` rate limited.

## Partial batch results

Batch endpoints may return HTTP 200 while individual rows fail. The CLI preserves the full `results` array, adds:

```json
{
    "batch_summary": {
        "success_count": 1,
        "failure_count": 1,
        "failed_identifiers": [{ "index": 1, "field": "companyId", "value": "42" }]
    }
}
```

and exits nonzero. When the failed rows map cleanly to request items, recovery includes a `retry_failed_items` argv containing only those rows.

## Mutation planning and retries

Dry-run returns a redacted local request plan and an execution argv with the generated idempotency key. `--plan` on supported single-resource PATCH commands first fetches the current resource and returns a before/requested-change diff; it sends no mutation. Bulk updates and merges reject `--plan` rather than pretending local schema validation is a server impact analysis.

If a mutation fails before the CLI can know whether the server applied it, the failure preserves the same key in a retry argv. Reusing a key with a different payload is rejected; replaying the same successful request returns its cached response, which may no longer be current after later writes.

## Truncated history

History endpoints currently expose a bounded `limit` but no page or cursor. When `history.length < totalCount`, the CLI adds machine-visible truncation metadata and, when useful, an argv that retries with the server maximum of 50. If the result remains truncated at 50, there is no honest continuation until the public API gains pagination.

Treat every `argv` as an argument vector. Do not join it into a shell command, because doing so reintroduces quoting and injection ambiguity.
