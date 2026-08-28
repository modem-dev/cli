# CLI Ergonomics Decision Log

> **DELETE THIS FILE after all CLI ergonomics work is merged.** This is a temporary
> decision log, not permanent documentation. Once every decision below has landed in
> the codebase and its PRs are merged, remove this file.

Temporary source of truth for the CLI ergonomics review on `fix/unify-help-syntax`.

Status: design discussion in progress. These decisions are not implemented unless the existing branch already happens to match them.

## Locked Decisions

### 1. Success protocol

- Normal Modem commands return one versioned envelope:

```json
{
    "protocol_version": "1",
    "ok": true,
    "data": {},
    "meta": {}
}
```

- Agent, pipe, and other non-TTY execution defaults to compact JSON. Interactive terminals default to pretty JSON.
- `data` and `meta` are always present. `data` is `null` when a command has no primary result.
- `data` contains only the command's normalized primary result. API pagination and transport fields move to `meta`; avoid `data.data` nesting.
- `meta` contains applicable operation, status, request ID, pagination, retry, warning, and provenance information.
- Successful envelopes never include `next_steps`. Agents decide what to do with successful results.
- `modem api` remains outside the success protocol because it is a raw API escape hatch.
- Help, shell completions, byte-faithful files, and other intentionally native output remain outside the envelope.
- Remove `--plan`. Agents own business planning. Keep offline `--dry-run` for request and schema validation.

### 2. JSONL

- JSONL is used only when explicitly requested with `--format jsonl`.
- JSONL writes raw resource records, one per line, without the standard envelope.
- JSONL is for incremental processing of paginated lists. Default JSON should be used when the caller needs one complete atomic result.
- JSONL never auto-spills to an artifact. Capturing an entire JSONL stream instead of processing it incrementally is discouraged.
- If a later page fails, already-emitted records remain on stdout, the structured failure goes to stderr, and the process exits nonzero.
- Help, the installed skill, and `describe` must explain when to use JSONL, the possibility of partial stdout, and the need to check the exit code.

### 3. Failure protocol

- Success and failure use one centralized envelope implementation.

```json
{
    "protocol_version": "1",
    "ok": false,
    "data": null,
    "error": {
        "code": "CLI_INPUT_INVALID",
        "message": "Input validation failed",
        "retryable": false,
        "details": {}
    },
    "meta": {}
}
```

- `error.code` is a stable machine identifier.
- `error.message` is a concise, safe explanation.
- `error.retryable` means the identical request could succeed later without modification.
- `error.details` contains structured, error-specific facts.
- Normal command failures write the envelope to stdout and exit nonzero. No `--json` flag is required.
- Failure prose is not duplicated to stderr.
- Failure `next_steps` is optional and contains only exact, deterministic recovery commands. It must not contain speculative business advice, secrets, or inline sensitive bodies. It must preserve relevant hashes, tenant guards, and idempotency.
- JSONL failures are the stream-specific stderr exception described above.
- For `modem api`, an HTTP response body remains byte-faithful on stdout and HTTP failure exits nonzero. A CLI failure before any response uses the standard Modem failure envelope.

### 4. Human diagnostics

- Do not add `--verbose`.
- Agent, pipe, and redirected execution produces no informational stderr.
- Status, request ID, pagination, retries, and warnings belong in envelope `meta`.
- Interactive terminals may show temporary progress for long operations.
- Do not print persistent trailing `Fetched ...` or `Status ...` lines.
- Do not duplicate failure prose on stderr.
- ANSI and color are allowed only for an interactive stderr when `NO_COLOR` is unset.

### 5. Projection with jq

- Remove `--fields` and use jq as the single projection language.
- Add `--jq <expression>` and return its transformed output directly, following `gh`-style behavior. This is an explicit envelope escape hatch.
- jq receives the complete standard Modem envelope. Example: `.data[] | {id, title}`.
- Apply jq before artifact spilling.
- Reject `--jq` combined with `--format jsonl`; jq evaluates the complete envelope while JSONL streams individual records.
- Use the system `jq` executable for the minimal implementation. Do not bundle a jq-compatible runtime yet.
- Invoke `jq` directly as a subprocess without a shell and pass the Modem envelope through stdin.
- Return `CLI_JQ_NOT_FOUND` when `jq` is unavailable and `CLI_JQ_FAILED` for jq syntax or runtime failures.
- Apply jq only after a command has produced a successful standard envelope. Command failures bypass jq and emit the unchanged standard failure envelope; jq's own failure also emits a standard `CLI_JQ_FAILED` envelope.
- The current development machine has `/usr/bin/jq`, version `jq-1.7.1-apple`.
- Update command help, the installed skill, `commands list`, `describe`, examples, and tests together. Remove stale `--fields` guidance everywhere.

### 6. Artifact core

- Keep automatic artifact spilling for non-JSONL output above 40 KB.
- Without `--jq`, store the complete would-be JSON envelope in the artifact. With `--jq`, store the exact transformed jq output bytes that otherwise would have gone to stdout, including multiple JSON values when the expression emits them.
- An oversized jq result returns the normal artifact receipt envelope instead of inline transformed output; the receipt hash and byte count describe the transformed bytes exactly.
- Automatic artifacts remain content-addressed, mode `0600`, and SHA-256 verified.
- Return artifact receipts through the standard success envelope under `data.artifact`.
- Receipt metadata marks the output as externalized.
- Receipts include the artifact path, format, byte count, and SHA-256 digest.
- Remove `modem artifact read` and its cursor/chunk continuation protocol.
- Agents inspect JSON artifacts directly with the system `jq`; the skill and help provide safe examples.
- Agents use bounded standard tools such as `head`, `sed`, or `rg` for raw text rather than dumping entire artifacts into context.
- Artifact receipts do not include successful `next_steps`.
- Keep JSONL streaming separate; JSONL never auto-spills.
- Without `--output-file`, automatic artifacts go to Modem's secure cache artifact directory, never the repository.
- A relative `--output-file` resolves from the command's current working directory. An absolute path is used exactly as supplied.
- Explicit output files contain the complete would-be output and return the same receipt shape with `automatic: false`.
- Receipts always expose the resolved absolute path.
- Explicit output files remain mode `0600`, use atomic creation, refuse overwrites, and reject symlinked path components.
- Do not add generic artifact sanitization. Arbitrary API and custom-field data cannot be redacted reliably without corrupting output or creating false confidence.
- Do not add sensitivity metadata to receipts. Help and the installed skill state once that artifacts contain raw API data and should not be uploaded or committed blindly.
- Continue omitting secrets and request bodies from dry runs and diagnostics.
- Do not add automatic expiry or a cleanup command for P0. Cached artifacts persist until manually removed.
- `--output-file` is a successful-output destination; command failures do not write or replace that path.
- If a failure envelope itself exceeds the output budget, store the complete failure envelope in a secure automatic artifact and keep the emitted response as `ok: false`, `data: null`. Put the artifact receipt under `error.details.artifact`; never convert a failure into a success receipt.

### 7. Progressive disclosure

Composio's useful pattern is staged disclosure: discover a small candidate set, inspect one selected schema, then execute. Modem strengthens its existing equivalent rather than adding generated business plans.

Locked discovery levels:

1. `modem commands list` returns only a compact resource index with resource names, short summaries, and action names.
2. `modem commands list <resource>` returns compact action-selection facts: action, summary, side-effect class, and capabilities.
3. `modem describe <resource> <action>` returns the complete contract for exactly one operation.

The installed skill teaches this sequence and when to advance to the next level. Command help, README examples, the command-contract reference, structured errors, and tests must use the same flow. Errors provide an exact `describe` recovery command when schema inspection can resolve the problem.

Do not copy Composio's generated business plans, difficulty scores, or broad recommended workflows. Agents own planning; Modem supplies facts and deterministic recovery. Do not add simple/default/full human-help modes unless Modem's command surface becomes large enough to justify them.

`describe` always returns the full selected operation contract. Remove `--compact`, `--input-only`, and description-level `--fields`: the compact layer is `commands list <resource>`, and callers use the shared `--jq` projection when they need only part of a description, for example `--jq '.data.input_schema'`.

The minimal P0 `describe` payload contains only `command`, `summary`, `input_schema`, and `output_schema`. Envelope metadata contains the operation ID and one `schema_version`. The OpenAPI SHA remains an internal build-verification detail rather than normal output. Structured operation preconditions and indirect side effects are deferred beyond P0 because they require canonical API/OpenAPI metadata work.

### 8. Input vocabulary

- Keep generated `--input`/`--input-sha256` and raw `modem api -d, --data`/`--data-sha256` distinct. Generated input is a schema-known JSON object that may become query or body input; raw data is byte-oriented request-body input.
- Preserve the exact OpenAPI request shape, including plural wrappers such as `companies`, `people`, and `identifications`. Do not add hidden singular wrapping or unwrapping.
- Keep operation IDs as discovery/schema identities only. Do not add operation-ID execution grammar in P0.
- Defer shell-completion generation. Do not advertise it in P0.
- Update help, skill examples, and recovery errors so the generated/raw input distinction and plural wrappers are explicit.

### 9. Dry run

- Remove `--plan` everywhere: options, implementation, capabilities, help, skill, references, and tests.
- Generated mutation `--dry-run` remains offline and schema-aware. It performs no credential read, organization lookup, endpoint request, or server-state fetch.
- Generated dry-run validates path/input shape, bundled OpenAPI schema, semantic CLI constraints, option conflicts, and bounded deterministic request construction.
- Generated dry-run uses the standard success envelope and reports only non-sensitive validation facts. It does not expose resolved input values, resource IDs, headers, request bodies, or idempotency keys.
- Dry-run creates no recovery files, replay manifests, or successful `next_steps`, and does not mint an automatic idempotency key.
- `--output-file` writes the dry-run receipt through normal output rules; `--jq` receives its complete envelope; JSONL is rejected.
- Raw `modem api --dry-run` remains available as syntax-only validation. It validates method/path/query/header/body grammar, bounds, and JSON syntax when applicable, but never claims operation-schema validation.
- Raw dry-run remains outside the standard success envelope and emits no replay files, idempotency material, request values, or `next_steps`.

### 10. Batch outcomes and retries

- Every recognized successful batch includes a standardized `batch_summary` in envelope `meta`, including full success.
- Explicit row-level partial failure uses the standard failure envelope: `ok: false`, `data: null`, nonzero exit, complete safe row outcomes and summary under `error.details.batch`.
- Overall partial-batch `retryable` is false because retrying the identical full request would include already-successful rows.
- Emit `retry_failed_items` only when request/result cardinality and identifiers bind exactly and every selected failed row is explicitly marked retryable by a structured server contract.
- Free-form row error strings are never parsed to infer retryability. Until the server supplies row retryability, omit failed-only retry commands.
- A new failed-only request uses a new idempotency key and preserves digest-bound input plus tenant guards; it never reuses the full-batch key.
- Reordered, duplicate, missing, extra, or identifier-mismatched row results fail with `CLI_BATCH_RESPONSE_INDETERMINATE`, no guessed rows, and no retry command.
- Count-only responses succeed only when their documented identifiers/counts prove every requested item succeeded. Otherwise they fail as indeterminate with aggregate facts, no guessed failed rows, and no retry command.
- `batch_summary` uses one proof-oriented shape: `outcome` (`complete`, `partial`, or `indeterminate`), `requested_count`, `confirmed_success_count`, `confirmed_failure_count`, and `unresolved_count`. Include `failed_identifiers` only for failures bound to exact request rows.
- Full success places `batch_summary` in `meta`. Partial and indeterminate failures place the same summary under `error.details.batch.summary`; explicit row results live under `error.details.batch.results`, and safe count-only server facts live under `error.details.batch.reported`.
- Server work for row outcomes on topics bulk update, all merges, and identify is deferred beyond P0. P0 never invents missing server semantics.

### 11. Credentials

- Use one public `CLI_AUTH_REQUIRED` error code for every unavailable authentication state.
- `error.details.reason` is one of `missing`, `invalid`, `unreadable`, `insecure`, `unprotected`, or `rejected`.
- Never read a credential through a non-regular file, symlink leaf, symlink/junction ancestor, wrong POSIX owner, or group/other-readable mode. Accept secure owner-only read modes such as `0400` and `0600`.
- Include `modem auth login` as deterministic failure recovery only when login can safely repair the state. Unsafe or unreadable paths identify the reason safely but omit executable recovery.
- A normal-command server 401 maps to `CLI_AUTH_REQUIRED` with `reason: "rejected"`. Raw `modem api` preserves its byte-faithful HTTP response behavior.
- Harden logout so unsafe ancestors cannot redirect deletion outside the trusted credential path.
- Defer `modem auth status`; `whoami` plus structured local failure reasons are sufficient for P0.

### 12. Contract correctness and consistency

- HTTP 501 is always non-retryable and never receives retry/replay guidance. Existing transient 5xx and 429 handling remains unchanged.
- Keep the semantic-search fields in the bundled topic-list schema for now, but reject `embeddingSearch`, `minSimilarity`, and similarity sorting locally with a stable unavailable-capability error before authentication or network access.
- Derive each operation's pagination defaults, minimums, maximums, help text, and validation from its bundled schema rather than shared constants.
- Advertise JSONL only for paginated list operations. Every command's advertised formats must equal its accepted formats.
- Deduplicate identical validation issues and give malformed JSON an exact `describe` recovery command.
- Keep the archive reason optional in both code and documentation.
- Preserve typed exits, offline discovery, secure files, symlink defenses, idempotency, tenant binding, digest-bound live replay, response limits/timeouts, redaction, and raw traversal/URL protections.

## Research Conclusion

- Composio validates generated tool input from cached schemas and progressively discloses search candidates, one selected schema, then execution. Its generated business plans are intentionally not adopted.
- GitHub CLI keeps raw API behavior distinct, embeds jq, generates shell completions, and offers rich auth status. For P0, Modem adopts jq syntax but uses the existing system jq, and defers completions/auth status because they do not advance the agent-first core contract.
- OpenCode 2 confirms clean successful JSON and operation-ID API execution can coexist, but its empty-success unknown route and internal error leakage are explicit anti-patterns covered by Modem regression tests.
- Nia's synthesized cross-repository query returned HTTP 500; conclusions above were verified through Nia's direct indexed grep/read paths for `cli/cli` and `ComposioHQ/composio`, plus hands-on installed CLI probes.

## Current Position

All P0 product decisions are locked. The plan is prepared but not implemented. Remaining work is deterministic implementation, test migration, documentation synchronization, and verification.

## P0 Delivery Order

1. Centralize protocol envelopes, output defaults, metadata, and stderr behavior.
2. Simplify command surfaces: remove plan, fields, describe variants, and artifact reads; derive catalog pagination/formats; implement progressive discovery.
3. Add system jq and rewrite artifact spilling/receipts around complete output.
4. Normalize generated responses, dry runs, JSONL, and provable batch outcomes.
5. Harden credential reads/logout and normalize 401/501 classification.
6. Update README, skill, command contract, examples, tests, and package verification together.

## P0 Verification

Required automated evidence:

- Table-driven success/failure envelope tests across every command family.
- Process-level separated and merged stream tests for JSON, JSONL, raw API, jq, and artifacts.
- Schema-derived pagination and advertised-format parity tests for every generated operation.
- Dry-run tests proving zero credential reads, fetches, replay files, generated keys, or successful next steps.
- Batch tests for full success, explicit partial failure, missing retryability, count-only proof, and every indeterminate binding case.
- Credential tests for every `details.reason`, secure owner-only modes, unsafe paths, and logout containment.
- Regression tests for 401, 429, 501, empty responses, parser routing, secret redaction, idempotency, and digest-bound live replay.
- Packed-install smoke tests for offline discovery, bundled schema/skill, jq-missing behavior, and removed surfaces.

Run:

```bash
pnpm typecheck
pnpm lint:check
pnpm test
pnpm verify:pack
```

## Deferred Beyond P0

- Structured OpenAPI preconditions and indirect side effects.
- Server-provided row outcomes and retryability taxonomy for every batch endpoint.
- Whether semantic search becomes a supported public capability or is removed from the canonical API.
- API-key/service-principal actor representation in audit history.
- Uniform merge lifecycle, atomicity, tombstone/archive behavior, and restoration semantics.
- Company/person archive or delete product support.
- Canonical identifier normalization and complete server-generated OpenAPI parity CI.
- Shell completions, operation-ID execution, auth status, generic sanitization, and artifact retention/cleanup.

## Evidence Sources

- Sideshow session `BmHca6NJp7k`, posts `7T7qyogVj3w` and `WDPyDecUKTs`, including all available revisions
- Hands-on comparisons with Modem, Composio, OpenCode 2, GitHub CLI, Nia, and Hunk
- Current branch source and tests
- Nia-indexed `ComposioHQ/composio` and `cli/cli` source

`.deepsec/` is unrelated and must remain untouched.
