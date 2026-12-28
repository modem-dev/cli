# Changelog

Notable changes to `@modem-dev/cli`. The package is pre-1.0: a breaking change bumps the minor
version. See [RELEASE.md](RELEASE.md) for the release flow.

## Unreleased

The CLI was rebuilt around signing in as a person, with WorkOS Agent Registration. This release is **0.3.0**.

### Breaking changes from 0.2.x, and how to migrate

- **Sign-in is WorkOS Agent Registration, not a pasted API key.** `modem auth login` no longer prompts
  for a key. It asks for the person's email (`--email`), registers the CLI with the deployment's WorkOS
  AuthKit domain, and prints a claim link; on that page the person signs in, picks the organization and
  approves, then types the code the page shows into the CLI (`--code`). The AuthKit domain is discovered
  from `GET https://api.modem.dev/.well-known/oauth-protected-resource/v1` and its authorization-server
  metadata; `MODEM_AUTHKIT_DOMAIN` overrides it. A deployment without Agent Registration answers
  `CLI_SIGN_IN_UNAVAILABLE`; use `MODEM_API_KEY` there. See <https://api.modem.dev/auth.md>.
- **API key files are no longer read.** A `~/.modem/credentials.json` holding `{ "api_key": ... }`, as
  0.2.x wrote it, is refused with `CLI_AUTH_REQUIRED` and `error.details.reason: "legacy_api_key"`, and
  the key in it is never sent. Interactive use: run `modem auth login`, which replaces the file. CI and
  scripts: put the key in the `MODEM_API_KEY` environment variable and delete the file
  (`modem auth logout` deletes it; the key stays valid until you revoke it in the dashboard).
- **Text output on a terminal.** Results used to be pretty-printed JSON on a terminal; they are now
  text, and failures go to stderr. Pipes and scripts are unaffected: off a terminal the output is
  the same JSON envelope as before. To get JSON on a terminal pass `--json` or `--format pretty`.
- **`modem auth logout` revokes the registration at WorkOS first.** The stored sign-in is deleted only
  after WorkOS confirms; when it cannot be reached the command fails with `CLI_SIGN_OUT_FAILED`
  (retryable) and keeps the sign-in so the revoke can be retried. It no longer prints a dashboard page
  for revoking a key by hand. API keys are still revoked in the
  dashboard.
- **New exit code `6`** for work that is waiting on a person or a long run. Scripts that treat any
  non-zero exit as a hard failure should handle `6` by re-running `next_steps[0].argv`.
- **A sign-in is for one organization, picked on the claim page.** Every command acts in it, and the
  CLI sends no organization header. `modem org switch` (no argument) signs in again so the person can
  pick another, and revokes the sign-in it replaces. A claim approved without an organization is not
  stored: the command waits for one to be picked. API keys are unaffected.
- **`modem whoami` is no longer the only status check.** It still works. `modem auth status` reports the
  person, organization and role, and `modem status` reports the whole setup.
- **Commands are built from the OpenAPI spec bundled with the CLI.** The CLI no longer downloads
  `openapi.json` when it runs, so an API deploy cannot change or break an installed version, and
  `--help`, `modem commands list` and `modem describe` work offline. New API resources and parameters
  now need a CLI upgrade; `modem api` reaches them before that. `meta.catalog_source` is
  `bundled_openapi` instead of `remote_openapi`. The error codes `CLI_CATALOG_UNAVAILABLE` and
  `CLI_OUTPUT_CACHE_INVALID` are gone: remove any retry on the first. The cache under `~/.cache/modem/catalog` (or `$XDG_CACHE_HOME/modem/catalog`)
  is no longer read or written and can be deleted. `MODEM_CATALOG_FILE` still replaces the spec with a
  local file, and a file that is missing or invalid now fails every command, setup commands included.
- **`modem skill install` copies the skill; `--link` is optional.** A link into the package broke as
  soon as the package moved, which an `npx` cache does. The copy carries a `.modem-skill.json` marker
  with the CLI version and a hash of its files. Running `install` again replaces only this CLI's own
  copy or link, and is a no-op when the copy is current; a skill directory the CLI did not write, a copy
  edited since, or a link to somewhere else is refused (`CLI_SKILL_INSTALL_CONFLICT`,
  `CLI_SKILL_STALE_LINK_REPAIR_REFUSED`) and left alone. `skill status` reports `copied` and
  `outdated_copy` (with `version`) besides `linked`, `stale_link`, `conflict` and `missing`; the result
  of `install` adds `previous_status` and, for a copy, `version`. `modem init` installs a copy. To move
  from a 0.2.x link: `modem skill uninstall --scope <scope> --host <host>` if it still points at the
  installed package, or delete the dangling link, then `modem skill install`. `--link` keeps the old
  behavior.

### Added

- `modem init`: interactive setup for a person, or a step-by-step Markdown guide for a coding agent.
- `modem status`: sign-in, organization, integrations, MCP server, skill, and what to do next.
- `modem auth login --no-wait` / `--resume` / `--timeout` / `--force`, and `modem auth status`. A
  signed-in result is `{ status, already_signed_in, person, organization, role }`.
- `modem org switch`.
- `modem integrations connect <slug>`, and a table for `modem integrations list` on a terminal.
- `modem ask`: ask the Modem agent, with resume, follow-up and cancel.
- `modem mcp tools`, `describe`, `call` (with `--dry-run` and `--yes`), and `modem mcp install`,
  `uninstall`, `status` for Claude Code, Cursor and Codex.
- `modem skill uninstall`.
- Named profiles: `modem profile list|show|add|use|remove`, `--profile <name>` on any command, and
  `MODEM_PROFILE`. Each profile has its own endpoints, sign-in (and so organization) and pending
  sign-in. The `default` profile's files have not moved.
- Printed commands carry the profile. Under `--profile` or `MODEM_PROFILE`, every command a result
  names (`resume_argv`, `next_steps[].argv`, any `*_argv`, and commands in messages, help and the
  agent guide) includes `--profile <name>`, so it can be run as printed. `modem auth login --resume`
  in a profile with nothing pending fails with `CLI_LOGIN_RESUME_OTHER_PROFILE` and the command that
  resumes the sign-in in the profile that has one.
- `modem mcp install --host claude --scope user` runs `claude mcp add` itself when `claude` is on PATH
  and reports the command in `ran_argv`; `--print` only prints it. The state is read from Claude
  Code's configuration file (`~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json`), which this CLI
  never writes, and read again after each change: a change the file does not show is reported as
  `state: "unconfirmed"`. `modem status` now includes Claude Code's user scope.
- `pnpm test:hosts`: a conformance suite that runs the real `claude`, `codex` and `cursor-agent` in a
  throwaway HOME and checks that they read what `modem mcp install` writes.
- Onboarding telemetry: the setup commands (`init`, `auth login`, `org switch`, `integrations connect`,
  `mcp install`, `skill install`, `status` at the end of a setup) each send one small event. See
  "Telemetry" in the README for what is sent. Off with `MODEM_TELEMETRY=0` or `DO_NOT_TRACK=1`, and
  always off with `MODEM_API_KEY`.
- The sign-in link carries `utm_*`, `agent_host`, the setup's `run_id` and `cli_version` after AuthKit's
  `token`, so a signup from it is counted as a CLI signup. With telemetry off it carries only the token.
- `meta.warnings` on result envelopes.
- `--format text`, `MODEM_API_KEY`, `MODEM_APP_URL`, `MODEM_API_URL`, `MODEM_MCP_URL`.

### Changed

- An API operation can never take the name of a hand-written command: one that would is left out and
  reported under `meta.excluded_operations` with the reason `built_in_command`.
- `pnpm openapi:refresh` updates the committed spec that commands are built from.
- A credential is only ever attached to requests for the configured dashboard, API and MCP origins.
  The WorkOS API root the dashboard names must be `https` (or `http` on localhost).
- `modem mcp install` and `modem mcp uninstall` require `--scope project|user`, as `modem skill install`
  does (`CLI_OPTION_REQUIRED` without it); they no longer default to project scope, which wrote
  `.mcp.json` into whatever directory the command ran in. `modem mcp status` without `--scope` reports
  both scopes under `data.installations`.
- `modem mcp uninstall` deletes `.mcp.json`, `.cursor/mcp.json` or `~/.codex/config.toml` when removing
  the Modem entry leaves nothing else in it; a file with other servers or keys is kept.
- `modem api` returns IDs, query values and body content that a response repeats, instead of replacing them
  with `[REDACTED]`. The only request values it redacts are the session credential and the values of
  credential-bearing request headers such as `X-Api-Key`; one under 8 characters is sent but not redacted.
  A request is no longer refused because one of its values cannot be redacted. Gone: `CLI_API_RESPONSE_SECRET_COUNT_LIMIT`,
  `CLI_API_RESPONSE_SECRET_BYTES_LIMIT`, `CLI_API_RESPONSE_SECRET_TRAVERSAL_LIMIT`,
  `CLI_API_RESPONSE_SECRET_TOO_SHORT` and `CLI_API_RESPONSE_SECRET_NON_STRING`.
- A write whose outcome is unknown, or whose output failed after it was applied, is repeated by idempotency
  key. `error.details` carries `request_outcome` and the `idempotency_key` that was sent, `error.message`
  says to run the same command again with `--idempotency-key <key>`, and a terminal shows all three. The CLI
  never prints the command back, because its arguments may hold secrets, and no longer stores the request
  under the cache directory. A write that fails before it is sent, or that a 401 refused, reports no outcome.
  Failed reads carry no `next_steps` retry either. `--idempotency-key` and `--no-idempotency` are unchanged.
  Writes no longer call `GET /v1/whoami` first. Gone: `--replay-file`, `--replay-sha256`, `--consume-replay` and
  `--data-sha256` on `modem api`, `--input-sha256` on generated commands, and `--expected-org-id` on both;
  the error codes `CLI_API_REPLAY_FILE_REQUIRED`, `CLI_API_REPLAY_FILE_UNREADABLE`,
  `CLI_API_REPLAY_BODY_UNREADABLE`, `CLI_API_REPLAY_JSON_INVALID`, `CLI_API_REPLAY_MANIFEST_INVALID`,
  `CLI_API_REPLAY_SHA256_REQUIRED`, `CLI_API_REPLAY_OPTION_CONFLICT`,
  `CLI_API_REPLAY_IDEMPOTENCY_KEY_REQUIRED`, `CLI_API_REQUEST_BOUNDS_EXCEEDED`, `CLI_API_DATA_REQUIRED`,
  `CLI_INPUT_REQUIRED`, `CLI_ORGANIZATION_MISMATCH`, `CLI_RECOVERY_SHA256_INVALID`,
  `CLI_RECOVERY_INPUT_CHANGED`, `CLI_RECOVERY_ARTIFACT_EXPIRED`, `CLI_RECOVERY_ARTIFACT_INSPECTION_FAILED`,
  `CLI_RECOVERY_ARTIFACT_SYMLINK_REJECTED` and `CLI_RECOVERY_ARTIFACT_CONFLICT`; and the next-step
  actions `verify_identity`, `retry_request` and `replay_request`.
- stdout always receives the complete result or failure, whatever its size. Output above 40 KB used to be
  written to a file under `~/.cache/modem/artifacts/`, leaving only a receipt on stdout, so
  `modem topics list > topics.json` could save the receipt instead of the topics. The CLI now writes command
  output to a file only when you pass `--output-file <path>`, which works as before except that its receipt
  no longer has `automatic` or `meta.externalized`. Gone: `error.details.artifact`, the
  `MODEM_OUTPUT_BUDGET_BYTES` environment variable, and the error codes `CLI_OUTPUT_BUDGET_INVALID` and
  `CLI_JQ_OUTPUT_BUDGET_EXCEEDED`. Files that earlier versions left in `~/.cache/modem/artifacts/` (or
  `$XDG_CACHE_HOME/modem/artifacts/`) are no longer written or read, and can be deleted.

### Changes since the unpublished preview of this release

The rebuild's earlier preview signed in through an OAuth device grant served by the dashboard and kept an
organization selection in the CLI. Anything written against that preview needs these changes:

- Sign-in goes through WorkOS Agent Registration. The CLI no longer calls `/api/cli/device/*`,
  `/api/cli/config` or `/api/cli/logout`. `--no-wait` returns `verification_url`, `email`, `expires_at`,
  `waiting_for` and `resume_argv`; there is no `user_code` or `poll_interval_seconds`, and `--timeout`
  is gone from `auth login` and `org switch`. The stored sign-in has a new shape: one stored by the
  preview is `invalid`; run `modem auth login`.
- Removed: `modem org list`, `modem org switch <slug>` (it takes no argument now), the
  `Modem-Organization` request header, the `select_organization` next-step action, and the
  `organization_selected` telemetry event with its `automatic`, `organization_selected` and
  `organization_count` properties.
- Removed from `auth login` and `auth status` results: `organization_selection`, `organizations[]`
  (and their `use_argv`), `organization_refusal` and `onboarding_url`. Added: `role`. `auth status`
  for an API key has `person: null` and `role: null`, and no longer reports a file key as
  `deprecated`.
- `modem status`: `organization.state` is `selected` or `unknown` (no `needs_selection`, `none` or
  `sso_required`, and no `choices`); `next_steps[].step` is `sign_in`, `connect_integration`,
  `install_skill`, `update_skill` or `check_again`, and every step has `argv` (no `url`). Each `skill[]`
  entry has `state` (`linked`, `copied` or `outdated`) and, for a copy, `version`; an outdated copy
  adds an `update_skill` step and is never rewritten by `status`. `modem init` has four steps:
  sign-in includes the organization.
- `modem auth logout` reports `revoked` instead of `revoke_confirmed`.
- New error codes: `CLI_SIGN_IN_UNAVAILABLE`, `CLI_SIGN_IN_FAILED`, `CLI_ORGANIZATION_REQUIRED`,
  `CLI_ORGANIZATION_UNAVAILABLE`, `CLI_ORGANIZATION_CHANGED`. Gone: `CLI_ORGANIZATION_SELECTION_REQUIRED`,
  `CLI_ORGANIZATION_ONBOARDING_REQUIRED`, `CLI_ORGANIZATION_NOT_A_MEMBER`,
  `CLI_ORGANIZATION_SSO_REQUIRED`, `CLI_ORGANIZATION_SSO_BOUND_ELSEWHERE` and the
  `CLI_LEGACY_API_KEY_FILE` warning (the key file is refused instead).
- `CLI_LOGIN_DENIED` carries WorkOS's description in its message and no `reason_code`.

### Fixed

- `modem commands list`, `modem describe` and `modem skill path|install|uninstall` accept `--json` and
  `--format`, like every other command. `modem skill path --json` returns `{"path": ...}`.
- `modem ask --no-wait` and `modem auth login --no-wait` no longer say on stderr that they are waiting.
- The agent guide (`modem init --guide`) names `~/.modem/`, where sign-ins are stored, instead of
  `~/.config/modem/`.
- `modem status` under `--profile` or `MODEM_PROFILE` names the profile in the command its
  `auth.message` gives, as the `argv` already did.

### Known limitations

- The Modem MCP server does not yet accept a CLI sign-in or an org API key, only the OAuth tokens MCP
  clients get from it. Until it does, `modem ask`, `modem mcp tools`, `modem mcp call` and the MCP check
  in `modem status` are refused.

## 0.2.1

Last release of the API-key CLI.
