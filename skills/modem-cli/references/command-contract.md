# Modem CLI command contract

## Output modes

Every command writes one result. The format is `text` when stdout is a terminal and `json` otherwise; `--json`, or `--format text|json|pretty`, chooses explicitly (`jsonl` exists only for paginated resource reads). In `json` and `pretty` the result is the envelope described under "Success output" and "Failure output", on stdout. In `text` a success is human-readable text on stdout and a failure is written to stderr as `error: <message>`, `code: <CODE>` and, when there is one, `next: <command>`; stdout stays empty. Progress, prompts, and links a person must open are written to stderr in every format, before the command blocks. Every command accepts `--json` and `--format`. Two commands print prose rather than an envelope unless a machine format is named: `modem init` (the Markdown guide) and `modem skill path` (the bare path; `--json` gives `{"path": ...}`).

A warning about the invocation itself is written to stderr as `warning: <message>` and carried on the envelope, success or failure, as `meta.warnings: [{ "code": "...", "message": "..." }]`; the key is absent when there are none. No command raises one today.

Exit codes are stable: `0` success; `1` runtime, network or server failure, or a partial batch; `2` sign-in needed; `3` usage, validation, or a refused action; `4` not found; `5` rate limited; `6` still waiting on a person or a long-running run. Exit `6` always carries `error.retryable: true` and a `resume` entry in `next_steps`.

## Authentication

There are two credentials. A **person sign-in** is created by `modem auth login` and stored in `~/.modem/credentials.json` (directory `0700`, file `0600`) with its WorkOS Agent Registration identity (an assertion and a rotating refresh token; never an access token), the person's email, the AuthKit issuer and endpoints it was registered with, the WorkOS organization it is for, and the three origins it was made against. An **organization API key** is read from the `MODEM_API_KEY` environment variable, takes precedence when set, is bound to one organization, and is never stored by this CLI. A credential file holding `{ "api_key": "modem_..." }`, as CLI 0.2.x wrote it, is refused without sending the key: `CLI_AUTH_REQUIRED` with `error.details.reason: "legacy_api_key"`. `modem auth login` replaces it; `modem auth logout` deletes it and reports `api_key_still_valid: true`, because deleting the file does not revoke the key. Endpoints default to `https://app.modem.dev`, `https://api.modem.dev/v1` and `https://mcp.modem.dev/mcp`; `MODEM_APP_URL`, `MODEM_API_URL` and `MODEM_MCP_URL` override them (`https`, or `http` on localhost). A credential is attached only to requests for those three origins.

`modem auth login` uses WorkOS Agent Registration ([auth.md](https://api.modem.dev/auth.md)). It discovers the AuthKit domain from `GET <api origin>/.well-known/oauth-protected-resource/v1` (`authorization_servers[0]`) and that domain's `/.well-known/oauth-authorization-server` (`agent_auth.identity_endpoint`, `agent_auth.claim_endpoint`); `MODEM_AUTHKIT_DOMAIN` skips the first step. Every endpoint must be on the issuer's origin. It registers with `type: "service_auth"` and the person's email (`--email`, else the stored sign-in's, else a prompt at a terminal; `CLI_LOGIN_EMAIL_REQUIRED`, exit `3`, otherwise), writes the claim link to stderr, and opens a browser only when stderr is a terminal and `--no-open` was not given. On the claim page the person signs in, picks the organization and approves; the page shows a code, which the CLI asks for at a terminal or takes from `--code`. The CLI then completes the claim, exchanges the assertion for an access token, and stores the identity. Results: `data.status: "signed_in"` with `person` (`id`, `email`, `name`), `organization` (`id`, `slug`, `name`), `role` (`owner`, `admin` or `member`) and `already_signed_in`. `--no-wait`, or no terminal to prompt at, returns `data.status: "pending"` with `verification_url`, `email`, `expires_at` (the link's, five minutes out), `waiting_for` and `resume_argv` (`modem auth login --resume --code <code>`): exit `0` with `--no-wait`, otherwise exit `6` with `CLI_LOGIN_PENDING` and the same fields in `error.details`. `--resume` continues the one pending sign-in; without `--code` it prints a fresh link once the last one has lapsed (`CLI_LOGIN_CODE_REQUIRED`, exit `3`, while it is still valid and no terminal can prompt). `waiting_for` is `code`, `approval` (the code was sent before the person approved; a blocking resume retries for about 30 seconds first) or `organization_selection` (approved without an organization; nothing is stored). Other failures: `CLI_LOGIN_CODE_INVALID` (exit `3`), `CLI_LOGIN_EMAIL_INVALID` (exit `3`), `CLI_LOGIN_DENIED`, `CLI_LOGIN_EXPIRED` and `CLI_LOGIN_ALREADY_CLAIMED` (exit `2`; the pending sign-in is deleted and `modem auth login` starts again), `CLI_LOGIN_TOO_MANY_ATTEMPTS` and `CLI_SIGN_IN_RATE_LIMITED` (exit `5`, retryable; `error.details.retry_after_seconds` when known), `CLI_LOGIN_RESUME_UNKNOWN` and `CLI_LOGIN_RESUME_OTHER_PROFILE` (exit `3`), `CLI_SIGN_IN_UNAVAILABLE` (exit `1`; the deployment has no Agent Registration, use `MODEM_API_KEY`), `CLI_SIGN_IN_DISCOVERY_FAILED`, `CLI_SIGN_IN_SERVICE_UNAVAILABLE` (retryable) and `CLI_SIGN_IN_FAILED` (exit `1`). A usable stored sign-in is reported instead of starting a new one unless `--force` is given; a forced sign-in revokes the one it replaces. The claim token is kept only in `pending-login.json` (`0600`) and deleted when the claim completes or ends; it, the assertion, the refresh token and access tokens are never printed.

Every unavailable-credential state is `CLI_AUTH_REQUIRED` (exit `2`) with `error.details.reason`: `missing`, `invalid`, `unreadable`, `insecure`, `unprotected`, `rejected` (a server 401 that a new access token did not repair), `signed_out` (the refresh token was refused; the stored sign-in was removed), or `other_origin` (the stored sign-in belongs to a different deployment or AuthKit domain than the active profile, the endpoint variables or `MODEM_AUTHKIT_DOMAIN` name). `modem auth login` is offered as the next step only where it repairs the state.

Each command exchanges the stored assertion for an access token (about five minutes) at the AuthKit token endpoint and holds it in memory only; it mints another a minute before expiry and once after a 401. An expiring or refused assertion is renewed with the refresh token, which rotates: the new identity is stored before it is used. Renewal runs under a lock file beside the credential, so concurrent CLI processes share one rotation; a process that loses the race adopts the stored identity instead of signing out, and a lock left by a process that died is taken over after 15 seconds. A refused refresh token removes the stored sign-in (`signed_out`); `CLI_SIGN_IN_SERVICE_UNAVAILABLE` (exit `1`, retryable) means AuthKit was unavailable and the sign-in is kept.

`modem auth status` reports `credential.kind` (`person` or `api_key`), `credential.source` (`file` for a person, `environment` for an API key), `person`, `organization` and `role`; for an API key `person` and `role` are `null`. `modem auth logout` revokes the registration at the AuthKit revocation endpoint first and deletes the stored sign-in and any pending one only after it answers `200`: `data` is `{ removed: true, revoked: true }`. When the revoke fails it exits `1` with `CLI_SIGN_OUT_FAILED` (retryable) and keeps the sign-in, so running it again retries. An access token already minted stays valid until it expires, at most five minutes.

## Organizations

A person sign-in is for the one organization the person picked on the claim page, and every request acts in it: the CLI sends no organization header, and the API reads the organization and the person's role from the access token. There is no organization list or selection in the CLI. `modem org switch` starts a new sign-in (`--force`, with the same `--email`, `--no-open` and `--no-wait` options as `auth login`, finished through `modem auth login --resume --code <code>`) in which the person picks another; the stored sign-in keeps working until the new one is claimed, and is then revoked. With `MODEM_API_KEY` set it fails with `CLI_ORGANIZATION_FIXED` (exit `3`).

When the person leaves the organization, or it is deleted, Modem refuses the sign-in's tokens: `CLI_AUTH_REQUIRED` (exit `2`) with next step `modem auth login`. An access token for a different organization than the stored one is never used: `CLI_ORGANIZATION_CHANGED` (exit `2`), the stored sign-in is removed, and the next step is `modem auth login --force`; one for no organization is `CLI_ORGANIZATION_REQUIRED` with the same next step.

## Profiles

A profile is one deployment's endpoints with its own sign-in (and so its own organization), pending sign-in and refresh lock. The active profile is `--profile <name>` (accepted anywhere on the command line before a bare `--`), then `MODEM_PROFILE`, then the profile `modem profile use` stored, then `default`. The `default` profile is production and keeps its files directly under `~/.modem`; a named profile keeps its own under `~/.modem/profiles/<name>/`. `MODEM_APP_URL`, `MODEM_API_URL` and `MODEM_MCP_URL` override the active profile's endpoints. A name is 1 to 32 lowercase letters, digits, `-` or `_`.

- `modem profile list` returns `{ active, selected_by, profiles[] }`; each profile is `{ name, active, app_url, api_url, mcp_url, signed_in }`. `selected_by` is `flag`, `environment`, `config` or `default`. `signed_in` says a sign-in is stored, not that the server still accepts it.
- `modem profile show [name]` returns one profile (default: the active one, with `selected_by`).
- `modem profile add <name> [--app-url <url>] [--api-url <url>] [--mcp-url <url>] [--use]` creates one; an omitted endpoint is production's. It refuses `default` (`CLI_PROFILE_RESERVED`), an existing name (`CLI_PROFILE_EXISTS`), a bad name (`CLI_PROFILE_NAME_INVALID`) and an endpoint that is not `https` or loopback `http` (`CLI_ORIGIN_OVERRIDE_INVALID`).
- `modem profile use <name>` stores the active profile; `default` clears the stored choice.
- `modem profile remove <name>` deletes a profile and its pending sign-in and returns `{ name, removed, active_reset_to_default }`. A profile that still holds a sign-in is refused with `CLI_PROFILE_SIGNED_IN` and the argv that signs it out.

Naming a profile that does not exist fails with `CLI_PROFILE_UNKNOWN` (exit `3`) before the command runs.

Printed commands carry the profile. Every command a result names is under a key named `argv` or ending in `_argv` (`resume_argv`, `cancel_argv`, `next_steps[].argv`, ...), and is an array of strings whose first element is the program. When the active profile was selected by `--profile` or `MODEM_PROFILE`, each such array that starts with `modem` has `--profile <name>` inserted right after `modem`, unless it already names a profile, so it can be executed exactly as printed in an environment with no `MODEM_PROFILE`. A profile selected by `modem profile use`, and `default`, add nothing: a bare command resolves the same way. An argv for another program (`ran_argv` and `manual_argv` holding a `claude ...` command) is never changed. The same holds for text output, for commands written in `error.message` and `meta.warnings[].message`, and for `--help` and the agent guide; the `Usage:` synopsis line of `--help` is the one place a command is shown without it. `modem auth login --resume` in a profile with no pending sign-in, while another profile has one, fails with `CLI_LOGIN_RESUME_OTHER_PROFILE` (exit `3`), `error.details: { profile, pending_profile }`, and a `resume` next step whose argv names that profile; `CLI_LOGIN_RESUME_UNKNOWN` remains the answer when no profile has one.

## Telemetry

The onboarding commands send setup events to `POST <dashboard>/api/cli/events`; no other command sends anything. The body is `{ run_id, event, cli_version, os, agent_host?, properties? }`. `event` is one of `init_started`, `login_started`, `login_completed`, `login_failed`, `integration_connect_started`, `integration_connected`, `integration_connect_timed_out`, `mcp_installed`, `skill_installed`, `setup_completed`. `properties` may hold only `integration` (slug), `host` (`claude`, `cursor`, `codex` or `gemini`; left out for the portable `.agents` skill target, because the server drops an event naming any other host), `code` (a `CLI_*` error code), the booleans `interactive`, `no_wait`, `resumed`, `already_connected`, `user_scope`, and the count `connected_count`. No request carries a credential: neither an access token nor an API key is ever sent. The server answers `204` with no body, or `400`, `413` or `415` to a request it refuses; no answer, and no failure to get one, changes a command's result or exit code.

`run_id` is created by the first event of a setup and kept in `~/.modem/telemetry.json` (mode `0600`), so separate commands share it; `setup_completed` (sent by `modem status` or the end of `modem init` when `ready` first becomes true for a setup this machine started) clears it. Telemetry is off when `MODEM_TELEMETRY` is `0`, `false`, `off` or `no`, when `DO_NOT_TRACK` is set to anything but empty, `0` or `false`, and whenever `MODEM_API_KEY` is set. The first event prints a one-time notice on stderr. Unless telemetry is off, a `modem auth login` claim link on the dashboard's own origin carries, after AuthKit's `token`, `utm_source=modem_cli`, `utm_medium=cli`, `utm_campaign=agent_sign_in`, `utm_content` (the detected agent host, or `terminal`), `agent_host` (when one is detected), `run_id` (the setup's, started then if none is current) and `cli_version`, so the dashboard can count a signup from it as a CLI signup; a link on any other origin is left as AuthKit sent it. Each request is abandoned after 1.5 seconds and the first failure stops telemetry for that invocation; neither changes stdout, the exit code, or `meta`.

## Setup

`modem status` reports `ready`, `cli_version`, `auth.state` (`signed_in`, `api_key`, `signed_out`, `error`), `organization.state` (`selected` with `slug` and `name`, or `unknown`), `integrations` (`state`, `connected[]`, `connectable[]`), `mcp` (`url`, `state`, `tool_count`, `hosts[]`; Claude Code user scope is not probed here, use `modem mcp status`), `skill[]` (`host`, `scope`, `path`, `state`: `linked`, `copied` or `outdated`, and for a copy the `version` of the CLI that wrote it), `profile` (only when it is not `default`), and ordered `next_steps[]` (`step`: `sign_in`, `connect_integration`, `install_skill`, `update_skill` (an outdated copy; `status` never rewrites it) or `check_again`; `detail`; `argv`). It exits `0` whenever it could produce the report; `ready` is true when a credential works and at least one integration is connected.

`modem init` prints the agent setup guide when stdin or stdout is not a terminal, when an agent environment variable is set (`AI_AGENT`, `CLAUDECODE`, `CURSOR_AGENT`, `CODEX_SANDBOX`, `GEMINI_CLI`), or with `--guide`; it needs no sign-in and changes no setup (it sends the `init_started` telemetry event unless telemetry is off). Otherwise, or with `--interactive`, it runs the interactive setup: questions and progress on stderr, answers read as lines from stdin, and the `modem status` report as the result.

## Integrations

`modem integrations list` is the generated list command; rows carry `slug`, `displayName`, `state` (`connected`, `not-connected`, `available`, `locked`), and when applicable `requiredPlan`, `externalName`, `connectedAt`, `connectUrl`, `settingsUrl`. `modem integrations connect <slug>` resolves the row, refuses `locked` (`CLI_INTEGRATION_LOCKED`) and rows with nothing to connect (`CLI_INTEGRATION_NOT_CONNECTABLE`), writes the absolute dashboard URL to stderr, opens it only for a person at a terminal, then re-reads the list every `--interval` seconds (default 5) until the row is `connected` or `--timeout` (default 600) passes. Results: `data.status: "connected"` (with `already_connected`), or with `--no-wait` `data.status: "pending"` with `connect_url` and `resume_argv`. A timeout exits `6` with `CLI_INTEGRATION_CONNECT_PENDING`. `data.warning` is set when the signed-in person's role cannot connect integrations. A connect URL that would leave the dashboard origin is never followed.

## MCP

`modem mcp` talks to the Modem MCP server over Streamable HTTP with the same credential. The client requests protocol version `2025-06-18`, accepts JSON and event-stream responses, honours a session id when the server issues one, and relays server progress to stderr. Tools are whatever `tools/list` returns.

- `modem mcp tools` returns `server` and `tools[]` (`name`, `effect`, `description`). `effect` is `read` when the tool's `readOnlyHint` is true, `write` when `destructiveHint` is false, and `destructive` otherwise, including when the server gives no annotations.
- `modem mcp describe <tool>` returns the tool as the server describes it plus `effect` and `requires_confirmation`.
- `modem mcp call <tool> [--input <json|@file|->]` validates the input against the tool's `inputSchema` (`CLI_INPUT_INVALID` with `field_issues`), then calls it. A tool whose effect is not `read` needs `--yes`, or a "y" from a person when stdin and stderr are terminals; otherwise `CLI_CONFIRMATION_REQUIRED` (exit `3`) with the confirming argv. `--dry-run` returns `{dry_run, sent: false, tool, effect, requires_confirmation, input, validation}` and calls nothing. A result is `{tool, effect, structured_content, content}`; a tool-level error is `CLI_MCP_TOOL_ERROR` (exit `1`).
- Failures: `CLI_MCP_TOOL_UNKNOWN` (exit `4`), `CLI_MCP_UNAVAILABLE` (retryable: unreachable, 5xx, or a stream that ended early), `CLI_MCP_REQUEST_FAILED` (a JSON-RPC error; `error.details.rpc_code`), `CLI_MCP_RESPONSE_INVALID`, `CLI_MCP_PROTOCOL_UNSUPPORTED` (upgrade the CLI), `CLI_RATE_LIMITED`, and the authentication and organization codes above.
- `modem mcp install|uninstall --host <claude|cursor|codex> --scope <project|user>` manages the server's entry in a coding agent's configuration: `.mcp.json` (Claude Code, project), `.cursor/mcp.json` or `~/.cursor/mcp.json`, `~/.codex/config.toml`. `--scope` is required (`CLI_OPTION_REQUIRED`, exit `3`, without it); Codex has user scope only (`CLI_MCP_HOST_SCOPE_UNSUPPORTED` for `project`). Only the URL is written. `uninstall` deletes a JSON file left holding only an empty `mcpServers`, and a `config.toml` left empty; a file with anything else in it is kept. `modem mcp status --host <host> --scope <scope>` reports one scope in the same shape; without `--scope` it reports `{host, url, installations: {project, user}}`, each a report or `null` for a scope the host does not have. `data.state` is `installed`, `absent`, `different_url`, `conflict`, `unreadable`, `manual` or `unconfirmed`. Claude Code user scope is a file this CLI reads but never writes: `$CLAUDE_CONFIG_DIR/.claude.json` when `CLAUDE_CONFIG_DIR` is set, otherwise `~/.claude.json`, reported as `path`. The state is the top-level `mcpServers.modem` entry of that file, under the same ownership rule as `.mcp.json`: an entry with anything beyond `type` and `url` (a command, headers) is `conflict`. A `modem` server Claude Code holds for one project (local scope) is not user scope and is ignored. `install` and `uninstall` run `claude mcp add --transport http --scope user modem <url>` or `claude mcp remove --scope user modem` only when the state calls for it, report the command as `ran_argv`, and read the file again: `installed` or `absent` is reported only when the file shows it, otherwise `state: "unconfirmed"`, `changed: false`, with `manual_argv: ["claude", "mcp", "get", "modem"]` to check by hand. `status` runs nothing, so `modem status` includes this scope. With `--print`, when `claude` is not on PATH, or when the file cannot be read as expected, nothing is run and the result is `state: "manual"` with `manual_argv` to run instead. A `claude` command that fails is `CLI_MCP_HOST_COMMAND_FAILED` (exit `1`). A file that cannot be parsed (`CLI_MCP_HOST_CONFIG_UNREADABLE`) or an entry named `modem` that this CLI did not write (`CLI_MCP_HOST_CONFIG_CONFLICT`) is refused and left unchanged.

`modem ask` drives the agent tools: `modem_agent_invoke` (or `modem_agent_send_message` with `--conversation`), then `modem_agent_get_run` with `wait_seconds` up to 25 until the run ends or `--timeout` (default 600) passes. Success is `{status: "completed", conversation_id, run_id, text, follow_up_argv}`. `--no-wait` returns `{status: "working", ..., resume_argv}`. A timeout is `CLI_AGENT_RUN_PENDING` and an interrupt (Ctrl-C) is `CLI_AGENT_RUN_INTERRUPTED`, both exit `6` with the resume argv and `error.details.cancel_argv`; neither cancels the run. `CLI_AGENT_RUN_FAILED` carries the agent's message, `retryable`, and `error.details.agent_error_code`; `CLI_AGENT_RUN_CANCELLED` and `CLI_AGENT_UNAVAILABLE` (the server does not offer the agent tools to this credential) complete the set. `--cancel` with `--conversation` and `--run` cancels and returns the server's status (`cancelled` or `already_terminal`).

## Catalog resolution

The CLI ships no OpenAPI spec. Before a generated command runs it resolves the live public spec from `openapi.json` under the API root (`https://api.modem.dev/v1/openapi.json` unless `MODEM_API_URL` says otherwise) with a per-user disk cache: a cache younger than five minutes serves without the network, a stale cache revalidates conditionally, and fetch failures serve the cached copy only inside the endpoint's 24-hour `stale-while-revalidate` window. When nothing resolves, generated commands and discovery fail with one stable, retryable `CLI_CATALOG_UNAVAILABLE` code while `init`, `status`, `auth`, `org`, `profile`, `ask`, `mcp`, `skill`, `api`, `topics url` (which derives its link locally), and `--version` keep working, none of which reads the catalog. `MODEM_CATALOG_FILE=<path>` pins a local spec file, bypassing the network and cache; a pin that cannot be read fails loudly with `CLI_CATALOG_FILE_INVALID` (exit `3`, not retryable — the path is caller configuration, so retrying changes nothing), and one whose contents do not validate fails with `CLI_CATALOG_INVALID`. Discovery `meta.catalog_source` is `remote_openapi` or `local_file`.

A spec is rejected as a whole only when it is not a usable OpenAPI document or yields no command at all. A single operation the CLI cannot expose is left out and the rest of the catalog is adopted: `modem commands list` then carries `meta.excluded_operations`, one `{ method, path, operation_id?, command?, reason }` entry per operation, and `modem commands list <resource>` carries the entries that would have been that resource's commands. `reason` is one of `built_in_command` (the name belongs to a command the CLI registers itself), `command_name_conflict`, `resource_shape_conflict`, `command_name_unusable`, `path_parameters_unsupported`, `input_constraint_mismatch`, or `operation_invalid`. The key is absent when nothing is excluded. An excluded operation has no generated command and is not describable; reach it with `modem api`.

## Discovery

Discovery is staged and unauthenticated. `modem commands list` returns a compact resource index: each resource with a short summary and its action names. `modem commands list <resource>` returns the action-selection facts for one resource: each action's summary, side-effect class, and capabilities, plus a `shortcuts` array for resources that expose client-side or canonical-backed shortcuts. `modem describe <resource> <action>` returns the full contract for exactly one operation — `command`, `summary`, `path_parameters`, `input_required`, `input_schema`, and `output_schema`, plus `input_default` when the CLI sends an input of its own if none is given (`topics archive`) and a `jsonl` stream contract for paginated reads — with the operation id and the active catalog's `schema_version` in envelope `meta`. Omit the action only for single-operation root commands such as `identify` and `whoami`. The active spec artifact's exact SHA-256 stays an internal detail and is not part of normal discovery output. `describe` has no compact or input-only modes; use the shared `--jq '.data.input_schema'` projection to bound its output. Human-readable usage always appends `--help` to the ordinary command path, for example `modem topics --help` or `modem topics list --help`; positional `help` pseudo-commands are not supported.

## Input

Resource commands accept one JSON object through `--input`. GET input becomes query parameters; mutation input becomes the JSON request body. Positional resource IDs are URL-encoded path parameters. Explicit `--page` and `--limit` cannot duplicate fields inside `--input`. Stdin and `@file` request input are capped at 16 MiB; file input must be a regular file, so links, directories, pipes, devices, and sockets are refused. Recovery argv binds mutable input with `--input-sha256`; execution refuses a file whose bytes changed after review.

`--input` carries the exact OpenAPI request shape, including plural wrappers such as `companies`, `people`, and `identifications`; the CLI performs no singular wrapping or unwrapping, so a batch create sends `{"companies":[...]}` verbatim. The catalog topic-list schema still carries the semantic-search fields, but the capability is not yet supported: `embeddingSearch`, `minSimilarity`, and a `similarity` sort are rejected locally with a stable `CLI_CAPABILITY_UNAVAILABLE` error before authentication or any network access. Each operation's pagination defaults, minimums, maximums, help text, and validation come from its catalog schema, not shared constants. Generated `--input`/`--input-sha256` (a schema-known object destined for query or body) stays distinct from the raw `modem api -d, --data`/`--data-sha256` request body, which is byte-oriented and transmitted without schema validation or wrapping. Operation IDs are discovery and schema identities only; the CLI has no operation-ID execution grammar and does not generate shell completions.

Standard success-envelope commands accept `--jq <expression>`. The system jq executable receives the complete envelope, and its exact stdout replaces the envelope. Invoke jq projection only on success: command failures bypass it unchanged, while missing jq and jq execution failures produce standard `CLI_JQ_NOT_FOUND` and `CLI_JQ_FAILED` envelopes. `CLI_JQ_FAILED` carries `jq_exit_code` in `error.details` — replaced by `termination` when the run was killed for exceeding its time or output budget rather than exiting on its own — plus a bounded, control-escaped `jq_stderr` excerpt whenever jq wrote any stderr at all, so read `jq_stderr` before rewriting the expression. jq runs directly without a shell and cannot be combined with JSONL.

## Topic dashboard URLs

`modem topics url <topicId> --org <slug>` returns the canonical production topic URL in the standard success envelope without authentication or an API request. `MODEM_ORG_SLUG` is the only configuration fallback. The CLI never launches a browser; the caller decides whether to present or open the returned URL.

`topics list` and `topics get` accept `--include-url`; each returned topic gains `dashboard_url`, including projected and JSONL output. Every URL is pinned to `https://app.modem.dev/{orgSlug}/topics/{topicId}`. The CLI intentionally provides no localhost, preview, or arbitrary dashboard-host override.

## Success output

In machine formats, normal commands emit compact JSON (`--format pretty` indents it); on a terminal the default is text (see "Output modes"). `data` and `meta` are always present; commands with no primary result use `data: null`. Transport, pagination, operation, warning, and provenance facts live in `meta`. Successful envelopes never include `next_steps`:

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

In `json` and `pretty` formats, failures use the versioned envelope, write it only to stdout, and exit nonzero:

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

`retryable` means the identical request could succeed later without modification. `details` and `meta` are always present; `next_steps` is omitted unless deterministic recovery is available, and when present is a one-element array. Execute `next_steps[0].argv` once as an argument array and evaluate the new result before continuing. Exit codes are listed under "Output modes". HTTP 501 is always non-retryable and never receives retry or replay guidance; transient 5xx and 429 retry handling is unchanged. Identical validation issues are deduplicated, and malformed `--input` JSON returns an exact `modem describe` recovery command. Valid JSON errors are decoded before exact-secret and credential-field redaction, so JSON escapes cannot bypass redaction. Non-object JSON diagnostics appear under `error.details.body`. Malformed or non-JSON error bodies are omitted and represented only by content type, byte count, and SHA-256. Terminal output renders untrusted control bytes inert. JSONL failures use the same envelope on stderr so stdout remains record-only. A raw `modem api` HTTP failure writes exact response bytes to piped or redirected stdout and exits nonzero. Interactive output escapes control bytes, and a body that reflects the session credential or a credential-bearing request header value fails closed with the safe standard envelope. A CLI failure before any response also uses the standard envelope.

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

Generated-command dry runs return only non-sensitive validation facts in the standard success envelope — that the path and input shape, catalog OpenAPI schema, semantic CLI constraints, option conflicts, and bounded deterministic request construction all validated — without prescribing the next action. They expose no resolved input values, resource IDs, headers, request body, or idempotency key, mint no idempotency key, and create no recovery files or `next_steps`; `--output-file` writes the receipt through normal output rules, `--jq` receives the complete envelope, and JSONL is rejected. Raw `modem api --dry-run` output is stricter and shape-only: its public request metadata contains the method, path-segment/query-parameter/header counts, body byte count, a finite `json|form|text|other` body kind, and body SHA-256. It never emits caller-supplied request paths, query entries, header names or values, raw content types, idempotency keys, or body text, and it creates no recovery artifacts or `next_steps`. Unlike large-output artifacts, mutation replay artifacts preserve request inputs for recovery. A qualifying ambiguous live raw mutation failure stores its exact request in a mode-`0600`, digest-bound replay manifest and body sidecar. Its retry argv includes `--consume-replay`; after both the request and response output succeed, that option makes a best-effort removal of only manifest and body artifacts contained by Modem's replay cache without symlinked or junction ancestors. Request or output failure retains unexpired artifacts for retry. Successful manual `--replay-file` execution does not immediately remove its source unless consumption is explicit, and even explicit consumption does not remove files outside Modem's replay cache. Independently, replay-cache artifacts expire after 24 hours and are removed opportunistically. As with other portable containment checks, a concurrent same-user ancestor rename remains a documented residual race between validation and removal. The only request values redacted from raw `modem api` responses and failures are the session credential and the values of credential-bearing request headers (names containing `api-key`, `authorization`, `cookie`, `credential`, `password`, `secret`, or `token`); a header value under 8 characters is sent but not redacted. Path segments, query values, and body content that a response repeats come back unchanged. Independently of the request, JSON response fields with credential-bearing names are still redacted.

Raw bodies declared as `application/json` or `application/*+json` must contain valid JSON in dry-run and live execution. Raw dry-run receipts always go to stdout; `--output-file` applies only to live raw responses. Idempotent raw mutations that exceed replayable path or query limits fail with `CLI_API_REQUEST_BOUNDS_EXCEEDED` before authentication.

Every automatic mutation replay manifest must already contain the idempotency key used by the original request. Replay fails locally when that key is absent rather than generating a new key that could duplicate an ambiguously applied mutation.

Before generated and raw mutations, the CLI calls `GET /v1/whoami`. Recovery argv includes `--expected-org-id`, and execution refuses a different active organization. Generated-command dry runs do not authenticate or fetch, so they report tenant binding as unavailable; the execution/retry step becomes organization-bound when the mutation command runs.

If a mutation fails before the CLI can know whether the server applied it, the failure preserves the same key and private input reference in a retry argv. A post-send output failure reports `request_outcome: "applied"` with that key instead of implying the mutation failed. A raw mutation run with `--no-idempotency` receives no executable retry or replay action after failure because repetition cannot be made safe. Reusing a key with different payload bytes is refused locally or rejected by the server; replaying the same successful request can return an older cached response, so fetch current state when it matters.

## Truncated history

History endpoints currently expose a bounded `limit` but no page or cursor. When `history.length < totalCount`, the CLI adds machine-visible truncation metadata without inventing a continuation. There is no honest continuation until the public API gains pagination.

Treat every `argv` as an argument vector. Do not join it into a shell command, because doing so reintroduces quoting and injection ambiguity.
