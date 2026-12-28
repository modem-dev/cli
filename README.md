# @modem-dev/cli

[Modem](https://modem.dev) from the terminal, for people and for coding agents: set up an organization,
ask the Modem agent about your customers, and query or update topics, companies and people.

## Requirements

- Node.js 24 or newer
- A Modem account (the CLI signs you in through the browser)

## Install

```bash
npm install --global @modem-dev/cli
modem --version
```

## Set up

```bash
modem init
```

On a terminal, `init` walks you through sign-in, choosing an organization, connecting an integration,
and (optionally) installing the Modem skill and MCP server for your coding agent. It ends with the same
summary `modem status` prints, and it is safe to run again.

Anywhere else, `modem init` prints a step-by-step guide for a coding agent and changes no setup. Tell
your agent: "run `modem init` and follow it". The guide is also bundled at
[`skills/modem-cli/references/agent-setup.md`](skills/modem-cli/references/agent-setup.md).

```bash
modem status        # where setup stands and what to do next
```

## Commands

| Command                                                 | What it does                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `modem init`                                            | Interactive setup on a terminal; the agent guide otherwise (`--guide`, `--interactive` to force) |
| `modem status`                                          | Sign-in, organization, integrations, MCP server, skill, and the next step                        |
| `modem auth login`                                      | Sign in through the browser (`--no-wait`, `--resume`, `--timeout`, `--no-open`, `--force`)       |
| `modem auth status` / `logout`                          | Who is signed in; end and remove the sign-in                                                     |
| `modem org switch`                                      | Sign in again and pick another organization on the sign-in page                                  |
| `modem integrations list`                               | Integrations and their state                                                                     |
| `modem integrations connect <slug>`                     | Open the connect page and wait until Modem reports it connected (`--no-wait`, `--timeout`)       |
| `modem ask "<question>"`                                | Ask the Modem agent and wait for the answer (`--conversation`, `--run`, `--cancel`, `--no-wait`) |
| `modem mcp tools` / `describe <tool>` / `call <tool>`   | List and call the Modem MCP server's tools (`--input`, `--dry-run`, `--yes`)                     |
| `modem mcp install` / `uninstall` / `status`            | Register the MCP server with Claude Code, Cursor or Codex (URL only)                             |
| `modem skill install` / `uninstall` / `status` / `path` | The bundled agent skill                                                                          |
| `modem <resource> <action>`                             | Commands generated from the public API: `topics`, `companies`, `people`, ...                     |
| `modem commands list`, `modem describe`                 | Machine-readable discovery of the generated commands                                             |
| `modem api METHOD path`                                 | Raw authenticated request                                                                        |

## Output and exit codes

On a terminal, results are text and errors are three lines on stderr (`error:`, `code:`, `next:`).
Everywhere else, every command writes one JSON envelope to stdout:

```json
{ "protocol_version": "1", "ok": true, "data": {}, "meta": {} }
{ "protocol_version": "1", "ok": false, "data": null, "error": { "code": "CLI_AUTH_REQUIRED", "message": "...", "retryable": false, "details": {} }, "meta": {}, "next_steps": [{ "action": "authenticate", "argv": ["modem", "auth", "login"] }] }
```

`--json`, or `--format text|json|pretty`, overrides the default in either direction. Progress and
anything a person must act on (a sign-in URL) goes to stderr in every format.

| Exit | Meaning                                                                      |
| ---- | ---------------------------------------------------------------------------- |
| 0    | Success                                                                      |
| 1    | Runtime, network or server failure                                           |
| 2    | Sign-in needed                                                               |
| 3    | Usage error, invalid input, or refused (for example a write without `--yes`) |
| 4    | Not found                                                                    |
| 5    | Rate limited                                                                 |
| 6    | Still waiting on a person or a long run; `next_steps[0].argv` resumes        |

## Sign in

```bash
modem auth login
```

The CLI asks for the email you sign in to Modem with, registers itself with WorkOS
[Agent Registration](https://api.modem.dev/auth.md), and prints a link (opening the browser when you are
at a terminal). On that page you sign in, pick the organization the CLI works in, and approve; the page
then shows a short code, which you type back into the CLI. The sign-in is stored in
`~/.modem/credentials.json` (a named profile's in `~/.modem/profiles/<name>/`; mode `0600`), renews
itself, and is only ever sent to the Modem deployment and the WorkOS AuthKit domain it was made against.
Access tokens last about five minutes and are never written to disk.

A coding agent that cannot hold a command open uses the two-step form:

```bash
modem auth login --email ada@example.com --no-wait --json    # returns verification_url and resume_argv
modem auth login --resume --code BCDF-GHJK --json            # the code the person reads off the page
```

`--resume` without `--code` prints a fresh link when the last one (valid for five minutes) has lapsed.
Exit `6` means the person has not finished yet; run `next_steps[0].argv`.

Every command acts in the organization you picked on the sign-in page. To work in another, run
`modem org switch`: it signs you in again and you pick there; the sign-in it replaces is revoked. The CLI never moves you to another
organization by itself: if you leave the one you chose, commands fail and tell you to sign in again.

For CI, set `MODEM_API_KEY` to an organization API key. It is read from the environment only; the CLI
never stores an API key. `modem auth logout` ends the stored sign-in's session and removes it from the
machine.

An API key file written by CLI 0.2.x (`{ "api_key": ... }` in `~/.modem/credentials.json`) is no
longer read, and the key in it is never sent. Run `modem auth login`, or move the key to
`MODEM_API_KEY`; `modem auth logout` deletes the file.

Coming from 0.2.x: see [CHANGELOG.md](CHANGELOG.md) for what changed and how to migrate.

## Connect integrations

```bash
modem integrations list
modem integrations connect slack
```

Connecting happens in the browser and needs an organization admin. The command prints the link, then
reads the integration list until that integration is `connected`. If that does not happen before
`--timeout` it exits `6` with the command that checks again; `--no-wait` returns the link immediately.

## Ask the Modem agent

```bash
modem ask "Which customers asked about SSO this month?"
modem ask "And which of those are on the enterprise plan?" --conversation <id>
```

The answer is the result; progress goes to stderr. A run spends agent credits and keeps going on the
server whatever the CLI does: Ctrl-C or `--timeout` stops the waiting and exits `6` with the command
that resumes, and `--cancel` stops the run.

## MCP tools

```bash
modem mcp tools
modem mcp describe update_topic
modem mcp call modem_docs --input '{"query":"webhooks"}'
modem mcp call update_topic --input @change.json --dry-run
modem mcp call update_topic --input @change.json --yes
```

Tools come from the server's own list. A tool the server marks read-only runs immediately; any other
tool needs `--yes` (or a "y" at a terminal prompt), and `--dry-run` checks the input against the tool's
schema without calling it.

To let your coding agent use the server directly:

```bash
modem mcp install --host claude --scope project   # writes .mcp.json in this directory
modem mcp install --host cursor --scope user
modem mcp install --host codex --scope user       # Codex has user scope only
modem mcp status --host cursor                    # both scopes; add --scope for one
```

`--scope` is required for `install` and `uninstall`, as for `skill install`, so nothing is written into
whatever directory you happen to be in. Only the server URL is written; the agent signs in itself the
first time it uses the server. `modem mcp uninstall --host <host> --scope <scope>` removes exactly what
`install` wrote, and deletes the file when nothing else is left in it.

Claude Code keeps user-scoped servers in a file it rewrites while running (`~/.claude.json`, or
`$CLAUDE_CONFIG_DIR/.claude.json`), so `modem mcp install --host claude --scope user` reads that file
but never writes it: it runs `claude mcp add --transport http --scope user modem <url>`, shows you the
command it ran, and reads the file again to confirm. With `--print`, or when `claude` is not on your
PATH, it prints the command for you to run instead. A `modem` entry you added yourself (a different
kind of server, or one with headers) is reported as a conflict and left alone.

## Endpoints and profiles

`MODEM_APP_URL`, `MODEM_API_URL` and `MODEM_MCP_URL` point the CLI at another deployment (defaults:
`https://app.modem.dev`, `https://api.modem.dev/v1`, `https://mcp.modem.dev/mcp`). An override must be
`https`, or `http` on localhost. A sign-in belongs to the deployment it was made against.

To stay signed in to more than one deployment, give each a profile:

```bash
modem profile add local --app-url http://localhost:3000 --api-url http://localhost:8787/v1 --mcp-url http://localhost:8788/mcp
modem --profile local auth login
modem --profile local status
modem profile use local        # make it the default for later commands
modem profile use default      # back to production
modem profile list
```

A profile has its own endpoints, sign-in (and so its own organization) and pending sign-in. The active profile
is `--profile <name>`, then `MODEM_PROFILE`, then the one chosen with `modem profile use`, then
`default` (production, stored where the CLI has always stored it). The endpoint variables above still
win over a profile's endpoints. To change a profile's endpoints, remove it and add it again;
`modem profile remove` refuses a profile that is still signed in.

Every command the CLI prints for you to run next can be run exactly as printed. When the profile came
from `--profile` or `MODEM_PROFILE`, those commands name it (`modem --profile local auth login --resume`),
in JSON (`resume_argv`, `next_steps[].argv`) and in text alike. When it came from
`modem profile use` or is `default`, they stay bare, because a bare command already resolves to it.
`modem auth login --resume` in a profile with no pending sign-in tells you which profile has one.

## Telemetry

The setup commands report setup progress to Modem so we can see where onboarding stalls: `init`,
`auth login`, `integrations connect`, `mcp install`, `skill install`, and
`status` when it first finds a setup finished. Nothing else does: no API, MCP or `ask` command sends
telemetry.

Each event is a `POST` to `<dashboard>/api/cli/events` with:

- a random id for this setup (kept in `~/.modem/telemetry.json`), the event name, the CLI version, your
  OS, and the coding agent the CLI is running under, if any;
- at most these details: an integration slug, an agent name (`claude`, `cursor`, ...), a CLI error code,
  and a few booleans and counts (for example whether a sign-in was resumed, how many integrations are
  connected);
- your sign-in, when you have one, so the event is tied to your account.

It never contains command input or output, names, email addresses, organization names, URLs, file paths,
or an API key.

The sign-in link `modem auth login` prints also says where it came from, so an account created from it
is counted as a CLI signup: when it is Modem's own claim page, after AuthKit's `token` it carries
`utm_source=modem_cli`, `utm_medium=cli`, `utm_campaign=agent_sign_in`, `utm_content` (the coding agent,
or `terminal`), `agent_host` when there is a coding agent, the setup's random id (`run_id`) and the CLI
version (`cli_version`). With telemetry off it carries only the token.

Turn it off with `MODEM_TELEMETRY=0` or `DO_NOT_TRACK=1`. It is always off when `MODEM_API_KEY` is set.
The CLI prints a one-time notice the first time it would send an event. A telemetry failure never changes
a command's output or exit code.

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
modem topics archive <topic-id> --reason 'Duplicate topic'
modem topics unarchive <topic-id>
```

`topics archive` and `topics unarchive` call the dedicated archive operation, `POST /topics/{topicId}/archive`, and
return its archive receipt (`topicId`, `archived`, `archivedAt`, `archivedByUserId`, `archivedReason`) rather than
the full topic. `--reason` is shorthand for the operation's `archivedReason` input; a bare `topics archive <topic-id>`
sends `{"archived":true}`. Against a pinned or cached spec that predates that operation, both run through
`topics update` and return the full topic.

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

`modem api` is the raw escape hatch. Its `-d, --data` body is sent without schema validation or wrapping and is distinct from the schema-known `--input` above. A body declared as `application/json` or `application/*+json` must still contain valid JSON. Operation IDs remain discovery and schema identities only — there is no operation-ID execution form — and shell completions are not generated.

Off a terminal (or with `--json`), normal commands return `{ "protocol_version": "1", "ok": true, "data": ..., "meta": ... }` as compact JSON; `--format pretty` indents it. Every command accepts `--json` and `--format`; `commands list` and `describe` emit the same envelope. Successful output never contains `next_steps`; transport, pagination, operation, and provenance facts live in `meta`. Raw API responses, JSONL records, help, version output, and byte-faithful files remain native output. Raw API dry runs are shape-only: stdout contains the method, path/query/header counts, body byte count, a finite `json|form|text|other` body kind, and body SHA-256. They never echo caller-supplied request paths, query entries, headers, content types, idempotency keys, or bodies.

Every write is sent with an `Idempotency-Key`: a generated one, or yours from `--idempotency-key <key>`; `--no-idempotency` sends none. When a write is sent and never answered, or its output fails after the server applied it, `error.details` carries `request_outcome` (`unknown` or `applied`) and the `idempotency_key` that was sent, and `error.message` says to run the same command again with `--idempotency-key <key>`, which does not apply the change twice. The CLI does not print the command itself, because its arguments may hold secrets. A write that fails before it is sent, such as when signing in fails, reports neither.

Successful commands keep status, request ID, pagination, retry, and warning facts in envelope `meta` instead of printing informational stderr. In machine formats, failures use the same versioned protocol: `{ "protocol_version": "1", "ok": false, "data": null, "error": { "code": ..., "message": ..., "retryable": false, "details": {} }, "meta": {} }`. They write only to stdout and exit nonzero; deterministic recovery appears only when available as the one-element `next_steps` array, whose command is `next_steps[0].argv`. If the complete failure envelope exceeds the output budget, the emitted response remains `ok: false` with `data: null` and places an automatic artifact receipt under `error.details.artifact`. JSONL keeps record-only stdout by writing a later failure envelope to stderr. A raw `modem api` HTTP failure writes exact response bytes to redirected or piped stdout and exits nonzero. Interactive terminals escape control bytes, and a response that reflects the session credential or the value of a credential-bearing request header (such as `X-Api-Key`) fails closed with the safe standard envelope. Those are the only request values redacted: IDs, query values, and body content that a response repeats come back unchanged. Failures before any HTTP response also use the standard envelope.

For incremental list processing, `--format jsonl` streams every page as one compact resource record per line. It cannot be combined with `--all`, `--page`, or a `page` field in `--input`; use `--limit` only to tune the request page size. If a later page fails, prior records remain on stdout, structured failure JSON is written to stderr, and the process exits nonzero. Always check the exit code before treating a JSONL stream as complete. JSONL never spills automatically; an explicit `--output-file` is written atomically and returns a normal JSON artifact receipt.

Responses are capped at 16 MiB in memory and all-pages JSON or JSONL at 64 MiB across pages, with 30-second header/body-idle deadlines and a five-minute total body deadline. Bounded `Retry-After` metadata is retained in `meta`; the CLI never emits `sleep` as a recovery command. Non-JSONL output above 40 KB spills automatically to a content-addressed, mode-`0600` cache artifact. The standard success envelope returns its resolved absolute path, format, byte count, and SHA-256 under `data.artifact`, with `meta.externalized: true`. Without `--jq`, the artifact contains the complete would-be envelope; with `--jq`, its bytes and digest describe the exact transformed stdout. Before reading an artifact, copy it to a private temporary snapshot and verify that snapshot's byte count and SHA-256 against the receipt. Parse only the verified snapshot. Render JSON with ASCII escaping, such as `jq -a '.data' "$artifact_snapshot"`; render bounded text as an escaped JSON string with `head -c 8192 "$artifact_snapshot" | jq -Rsa .`; inspect arbitrary raw bytes with `od -An -tx1 -N4096 "$artifact_snapshot"`. Never print artifact bytes directly to a terminal.

Use `--output-file <new-path>` for an explicit destination. Relative paths resolve from the current working directory, receipts always return the resolved absolute path, and explicit files return the same receipt shape with `automatic: false`. Raw `GET`/`HEAD` exports up to 1 GiB stream through a temporary mode-`0600` file and appear at the destination only after completion. Run `modem --help` for the complete command list.

## Install the bundled agent skill

The package includes a Modem CLI skill for agents that discover filesystem-installed skills:

```bash
modem skill install --scope user
modem skill status --json
modem skill uninstall --scope user
```

Use `--host claude`, `--host codex`, `--host cursor`, or `--host gemini` when targeting a host other than the default `.agents` directory.

`install` copies the skill and writes a `.modem-skill.json` marker with the CLI version and a hash of the
files. After upgrading the CLI, `modem status` reports the copy as outdated; run `install` again to update
it. The CLI replaces or removes only its own copy: a skill directory it did not write, a copy edited
since, or a link to somewhere else is left alone. `--link` installs a link to the package's skill
directory instead, which breaks when the package moves (an `npx` cache, a global upgrade).

## Publishing

```bash
pnpm typecheck && pnpm lint:check && pnpm test && pnpm test:e2e
pnpm test:hosts        # optional: runs the real claude, codex and cursor-agent found on PATH, in a throwaway HOME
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
runs stay fast while offline. A remote spec is adopted only after it passes the same parsing and document checks
every source shares; a newly fetched spec must also have every input and path schema compile before it is adopted,
so an uncompilable schema is a rejected spec rather than a failure of whichever command is run first. Its body is read under a hard 8 MiB budget enforced as the response streams, and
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

A single operation the CLI cannot expose never rejects the spec. An operation whose derived name belongs to a
built-in command (`auth`, `api`, `topics url`, ...), collides with another operation, cannot be registered as a
command name, or binds more than one path parameter is left out of the catalog, and every other command is adopted
as usual. Names the CLI assigns by hand always win, so a new API endpoint cannot take over or break an existing
command. `modem commands list` reports what was left out under `meta.excluded_operations`, with a `reason` for each;
the key is absent when the catalog exposes everything. Excluded operations stay reachable through `modem api`. A
spec is rejected as a whole only when it is not a usable OpenAPI document or yields no command at all.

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
every description for private implementation or rollout details before committing it. The export should match what
`https://api.modem.dev/v1/openapi.json` serves, so the suite fails here first when the live spec gains something
this CLI cannot derive:

```bash
# Replace openapi/openapi.json with the reviewed public export, then validate it:
pnpm test
```
