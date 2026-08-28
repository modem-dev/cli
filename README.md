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

The only credential source is `~/.modem/credentials.json`, containing exactly `{ "api_key": "modem_..." }`. The directory is mode `0700` and the file is mode `0600`; this CLI does not use an OS keychain. An unavailable credential exits `2` with one `CLI_AUTH_REQUIRED` code and an `error.details.reason` (`missing`, `invalid`, `unreadable`, `insecure`, `unprotected`, or `rejected` for a server 401); `modem auth login` recovery is offered only for the repairable reasons, and `modem auth logout` refuses to delete through an unsafe ancestor path. The credential read is bounded, which opens it no-follow: a symlinked or non-regular credential path, or one owned by another user, is reported as `insecure` rather than read. A credential you own but that other local users can read is reported as `unprotected`; `modem auth login` repairs it by rewriting at mode `0600`, and `chmod 600 ~/.modem/credentials.json` fixes it without replacing the key.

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

`--jq` is an explicit escape from the standard success envelope. Command failures keep the normal failure envelope unchanged. jq syntax or runtime failures return `CLI_JQ_FAILED`, carrying `jq_exit_code` in `error.details` — or `termination` in its place when the run was killed for exceeding its time or output budget — plus a bounded, control-escaped `jq_stderr` excerpt whenever jq wrote any stderr; a missing executable returns `CLI_JQ_NOT_FOUND`. jq cannot be combined with JSONL. Generated mutation dry runs return only non-sensitive validation facts (no resolved input, resource IDs, headers, request body, or idempotency key, and no minted key); they follow normal output rules, so `--output-file` and jq both apply to the dry-run receipt.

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

The package uses concrete registry versions, so either pnpm or npm can publish it without package-manager-specific protocol rewriting. The full flow — version bump, CI gates, publish, and what `verify:pack` proves — is documented in [RELEASE.md](RELEASE.md).

## The OpenAPI command catalog

Generated commands, their input schemas, and discovery output all come from one OpenAPI artifact resolved at startup.
The CLI is remote-first: it fetches the live public spec from `https://api.modem.dev/v1/openapi.json` (unauthenticated)
and derives the catalog from it, so newly shipped resources and parameters are usable without a CLI release.

Resolution is cached on disk under the Modem cache root (`~/.cache/modem/catalog/openapi.json` plus
`openapi.meta.json`). A cache entry younger than five minutes serves without touching the network, a stale entry is
revalidated with an `If-None-Match` conditional request, and a fetch failure is remembered for 60 seconds so repeated
runs stay fast while offline. A remote spec is adopted only after it passes the same parsing, schema, catalog
invariant, and command-registration checks every source shares; a newly fetched spec must also have every input and
path schema compile before it is adopted, so an uncompilable schema is a rejected spec rather than a failure of
whichever command is run first. Its body is read under a hard 8 MiB budget enforced as the response streams, and
control and format characters are stripped from spec prose before it is printed as command help. Any failure — offline, timeout, non-200, an oversized body, or an invalid spec —
degrades to the cached copy, so freshness degrades before commands break.

Across failures a cached spec keeps serving only inside the endpoint's `stale-while-revalidate` window (24 hours);
past that no catalog is adopted, so a long outage cannot pin the CLI to an indefinitely old catalog. The package
ships no spec of its own: on a cold start with no network and no cache, generated commands and discovery fail with
one stable, retryable `CLI_CATALOG_UNAVAILABLE` error while `auth`, `skill`, `api`, `topics url` (which derives its link from its arguments alone), and
`--version` keep working. The
cache itself is treated as security-relevant, because every command is derived from it: the catalog directory is
created mode 0700 and its files mode 0600, writes stage through an unpredictable temporary name and an atomic rename,
symlinked cache paths are refused, every directory from the cache home down to the catalog directory must be owned by
this user and not writable by anyone else, and the cache is used only under an explicit per-user cache home
(`XDG_CACHE_HOME` or `HOME`) rather than a predictable shared temporary directory. Cache metadata records the
artifact's SHA-256, so a torn or interleaved write can never pair one response's bytes with another's entity tag.

Discovery output reports which artifact a run used: `modem commands list` and `modem describe <resource> <action>`
carry `catalog_source` in envelope metadata, either `remote_openapi` or `local_file`.

```bash
modem commands list --jq '.meta'                            # { "schema_version": ..., "catalog_source": "remote_openapi" }
MODEM_CATALOG_FILE=./openapi/openapi.json modem commands list  # pins a local spec file, skips the network and cache
```

`MODEM_CATALOG_FILE=<path>` is the pin for air-gapped runs, deterministic tests, and spec development; the test suite
and `pnpm run verify:pack` set it so spawned binaries never depend on the live API. Unlike the network path, a pin
that cannot be read or does not validate fails loudly — it is caller configuration, not a freshness degradation. An
unreadable path exits `3` with `CLI_CATALOG_FILE_INVALID` rather than the retryable, network-class
`CLI_CATALOG_UNAVAILABLE`, since no amount of retrying makes a wrong path appear; a file whose contents do not
validate exits `1` with `CLI_CATALOG_INVALID`.

### Updating the committed development spec

The committed `openapi/openapi.json` file is not shipped in the package; it exists for the test suite, pack
verification, and offline development pins. Keep it current so tests exercise the real contract. To refresh it,
obtain a reviewed public OpenAPI export from the API maintainers, preserve its generated formatting, and inspect
every description for private implementation or rollout details before committing it:

```bash
# Replace openapi/openapi.json with the reviewed public export, then validate it:
pnpm test
```
