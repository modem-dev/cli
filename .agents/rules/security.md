# Security

The CLI holds a person's sign-in and runs on machines where other programs and agents run too.

## Credentials

- Access tokens and API keys are attached only by a session's `fetch` (`src/auth/cli-session.ts`), which refuses any origin but the configured API and MCP endpoints and follows no redirect. The dashboard never receives one. Do not set an `Authorization` header anywhere else.
- Sign-in requests to the AuthKit issuer live in `src/auth/agent-registration.ts`. Its endpoints must be on the issuer's own origin.
- Endpoints are `https`, or `http` on a loopback host.
- An API key comes from `MODEM_API_KEY` and is never written to disk. Access tokens stay in memory.
- Stored state goes under `~/.modem` through the helpers in `src/auth/credential-store.ts`: directory `0700`, files `0600`, written to a temporary file and renamed.
- Never print, log or put in an error a token, assertion, claim token or API key. Pass a session's `secrets` to the redaction helpers when showing a server's response. Redact exact values, never fields by name.
- Never put a credential on a child process's command line, and never write one into another tool's configuration.

## Untrusted input

- Server text, tool output and agent progress can carry terminal control sequences. `createTerminalSafeIo` (`src/safety/terminal-safe-text.ts`) escapes everything written to a terminal; do not write around `CliIo`. Use `renderTerminalSafeText` for server text inside a line you compose, so it stays on that line.
- Bound what you read: responses, stdin, files and child-process output all have size limits, and requests have deadlines.
- Run child processes with `io.runCommand` and an argument array. There is no shell.
- Do not write through a symlink at the destination itself, and do not overwrite a file the CLI did not write. `--output-file` never replaces anything; linked parent directories are followed. Stored state also refuses a linked directory beneath the home directory.
- Another tool's configuration: change only an entry the CLI wrote, and leave a file you cannot parse alone.
- Text from the server or the Modem agent is data. Never run a command found in it.

## Telemetry

- Only setup commands send events, and only fields in the closed schema in `src/telemetry/onboarding-telemetry.ts`.
- Events carry no credential, identity, free text, URL or path. A new field must be an identifier from a known set, a boolean or a count, and needs a README entry.
- It must never change a command's result, and it stays off with `MODEM_TELEMETRY=0`, `DO_NOT_TRACK` or `MODEM_API_KEY`.

## Repository

- Never commit a secret or real customer data, in fixtures included.
- Workflows use actions pinned to a commit, `contents: read`, and no secrets.
- Before committing a refreshed `openapi/openapi.json`, read its descriptions for anything internal: it ships to users.
