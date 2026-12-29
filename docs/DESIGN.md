# Design

Why the CLI works as it does, for maintainers. What users can rely on is in the [command contract](../skills/modem-cli/references/command-contract.md); this file does not repeat it.

## Shape

`src/index.ts` is the process: it sets the exit code and turns signals, a closed stdout and crashes into one abort signal. `runModemCli` in `src/cli.ts` is the whole CLI as one function. It takes everything outside the process as arguments (`fetch`, `CliIo`, a clock) and returns an exit code, so tests run it in-process and nothing needs mocking.

`runModemCli` resolves the profile, builds the command tree (`src/program.ts`), runs it, and reports any failure once.

| Directory        | Holds                                                                   |
| ---------------- | ----------------------------------------------------------------------- |
| `src/commands`   | Hand-written commands                                                   |
| `src/agent`      | Commands generated from the OpenAPI specification, and their discovery  |
| `src/auth`       | Sign-in, sessions, stored state, profiles                               |
| `src/http`       | The transport, idempotency keys, and what is known after a failed write |
| `src/mcp`        | The MCP client, tool calls, agent runs, and host configuration          |
| `src/output`     | Envelopes, text, `jq`, output files, and the process's own streams      |
| `src/safety`     | Bounded reads, secret redaction, terminal escaping                      |
| `src/onboarding` | The setup report and the agent guide                                    |
| `src/telemetry`  | Setup events                                                            |

## Output

A person gets text and a program gets one JSON envelope, chosen by whether stdout is a terminal. An agent reads the same facts from the envelope that a person reads as text, because both are rendered from it.

- **Recovery is data.** `next_steps[].argv` is an array, so it runs without shell quoting. It is present only when one command leads to recovery.
- **Exit codes are few.** Callers branch on seven values. `6` exists because an unapproved sign-in or a running agent is neither a failure nor a success: it means "run this again".
- **Results are never shortened.** A result goes to stdout whole, whatever its size, and to a file only with `--output-file`. A receipt in place of a result would break `modem … > file`.
- **Text renderers are optional.** A command without one gets a generic rendering, so `text` always works.

### Terminal escaping

`runModemCli` wraps `CliIo` in `createTerminalSafeIo` before any command runs. Everything written to a terminal passes through it, and control, bidirectional and invisible characters come out as visible escapes. This is the choke point: a command that forgets to escape is still safe. A pipe or a file gets the exact text.

Renderers also call `renderTerminalSafeText` where a server's text goes inside a line the CLI composes. That keeps it on one line and lets tables measure what is printed.

### Lists a person moves through

`modem init` draws lists that are redrawn in place and read one key at a time. That needs escape sequences, which the choke point above exists to stop, so they do not travel as text. `CliIo.terminal` is present when stdin and stderr are both a terminal that can redraw. A command gives it lines of spans, each a piece of text and at most one of three emphases (`bold`, `dim`, `accent`). `createTerminalSafeIo` escapes the text of every span, and only `src/output/terminal-frame.ts` turns an emphasis or a redraw into escape sequences. A command never writes one.

`src/output/process-terminal.ts` holds the raw-mode key reading and gives the terminal back when a frame closes: on an answer, on a failure, and before Ctrl-C is raised as the interrupt the rest of the CLI already handles. `askChecklist` in `src/output/checklist-prompt.ts` is the one prompt built on it. Without `CliIo.terminal` it prints the same rows with numbers and reads a line, so every step works over a pipe and in tests with scripted answers.

### Redaction

The CLI replaces only secrets it holds: the session's tokens, the API key, and the values of request headers whose names say they carry a credential. It does not redact fields by name, because that destroys real data (a topic about a password reset) and gives a false sense of safety.

A secret is matched as written, as JSON escapes it, and percent-encoded, in UTF-8 and UTF-16 bodies whatever charset they declare. One list of spellings (`listSecretSpellings`) serves stdout, `--output-file` and error messages. Base64, double encoding and a spelling that mixes encodings are not matched. When a raw error body repeats a held secret, the body is not printed at all.

### Files

`--output-file` writes to a private temporary file beside the destination and publishes it with a hard link, which is atomic and cannot replace an existing file. A filesystem without hard links fails instead of showing a partial file. The rule about links concerns the destination itself: linked parent directories are followed, as for any other program. Whatever can be refused is refused before a request is sent, so that a write is not applied and then lost.

## Writes

Every write goes through `src/http/mutation-executor.ts`, for resource commands and `modem api` alike. It sends an idempotency key and, on failure, reports what is known:

- sent with a key and not answered: `unknown`
- answered with a 2xx, and then the body, its processing or the output failed: `applied`
- failed while the session was obtaining a credential: neither, because the write was not sent or a 401 refused it

Recovery is the same command with the same key. The CLI does not print the command back, because its arguments can hold secrets it cannot recognize, and it does not save the request to disk.

A batch is judged by what its operation documents. Operations with per-row results are read row by row in any order; only a response that does not account for every row is indeterminate. Merge and bulk-update counts are never proof of failure, because the specification gives no meaning to a different count.

## Sign-in

A person signs in through WorkOS Agent Registration (`service_auth`), described at <https://api.modem.dev/auth.md>. The CLI registers with an email, the person approves on a page and picks an organization, and a short code comes back through the person. Nothing secret is typed. An agent that cannot hold a prompt open splits this into `--no-wait` and `--resume`; the claim token stays in a private file between them.

**Discovery.** The sign-in service is named by the API's protected-resource metadata (`authorization_servers[0]`), and its own metadata names the endpoints, which must be on its origin. `MODEM_AUTHKIT_DOMAIN` skips the first step.

**What is stored.** The assertion, the rotating refresh token, the service's endpoints, the email, the organization's id, slug and name, and the three origins the sign-in was made against. Access tokens last about five minutes and stay in memory. An API key is never stored.

**One token per server.** The API and the MCP server each accept only a token minted for their own address, so each exchange names its server as `resource` (RFC 8707). That is the `resource` in the server's metadata (RFC 9728) when it publishes one, otherwise its configured URL.

**Where credentials go.** A session's `fetch` is the only code that attaches a credential. It refuses every origin except the API's and the MCP server's, the dashboard's included, and follows no redirect. The assertion and refresh token go only to the sign-in service. A sign-in is bound to all three origins and the sign-in service it was made with: a change to any of them is `other_origin`, so a production sign-in is never sent to a preview.

**The organization** is the one in the token. The CLI has no organization list and sends no organization header, so nothing can disagree with the token. If a renewed token names another organization, it is not used and the sign-in is removed. If another process has switched organization meanwhile, the command stops and the new sign-in stays.

**Sign-out** revokes on the server first and deletes the file only when that succeeded. `--local` is the way out when the service cannot be reached.

### Renewal and the lock

Refresh tokens rotate, so two processes must not spend the same one. Renewal takes `credentials.lock`, reads the store again, and uses a sign-in another process already renewed. Before it spends the token it checks that the store can be written.

| Limit                              | Value | Reason                                                     |
| ---------------------------------- | ----- | ---------------------------------------------------------- |
| Renew before expiry                | 60 s  | A request never leaves with a token about to lapse         |
| One sign-in request                | 20 s  | 15 s for headers and 5 s for the body                      |
| A lock is stale                    | 25 s  | A holder makes one request, then a few local writes        |
| Waiting for the lock               | 28 s  | Longer than staleness, so a dead holder is always replaced |
| Obtaining a credential, as a whole | 180 s | A backstop; the limits above end first and name the cause  |

A lock is also stale when its process is gone from the same machine, or when its timestamp is in the future.

An interrupt does not cancel a renewal request in flight. The renewed sign-in is stored first, because the old refresh token is already spent, and then the command exits.

### Stored state

`~/.modem` has mode `0700` and its files `0600`. They are written to a temporary file and renamed. The CLI refuses to read a credential file that is a link or belongs to someone else, and to write or delete through a linked directory beneath the home directory. The home directory itself can be a link.

### Profiles

A profile is one deployment: three endpoints, and its own `credentials.json`, `pending-login.json` and `credentials.lock`. The default profile's files are directly in `~/.modem`. A named profile's are in `~/.modem/profiles/<name>/`, with its endpoints in `profile.json`.

The profile is resolved once, before any command is built, and bound to the invocation, so no command can forget it. A chosen profile that is missing or damaged is an error: falling back to `default` would run a command against production.

A profile's endpoints cannot be edited, because its sign-in is bound to them. A profile with a sign-in cannot be removed, because that would leave the sign-in alive on the server.

**Printed commands name the profile.** A profile from `--profile` or `MODEM_PROFILE` lasts one invocation, so a suggested command would otherwise run somewhere else. `src/auth/profile-argv.ts` adds `--profile <name>` where a result leaves the CLI, not where each command is built. It rewrites string arrays that start with `modem` under a key named `argv` or ending in `_argv`, and commands in the CLI's own prose. That key convention is therefore part of the contract. Text from a server is never rewritten.

## Interrupts

Ctrl-C and SIGTERM abort one signal, which `makeInterruptible` attaches to requests, waits and prompts. The command then fails like any other, with what it knows: a write in flight reports `unknown`, and a known agent run reports how to resume it. A second signal ends the process at once. A closed stdout aborts the same way and is not a failure.

## Commands from the specification

`openapi/openapi.json` is a build input, inlined into the executable. A CLI version always has the same commands, discovery works offline, and an API deploy cannot break an installed CLI. In exchange, a new endpoint needs a release; `modem api` covers the time between.

An operation the CLI cannot expose is left out and reported under `meta.excluded_operations`, and the others still work. The test suite fails when the committed specification leaves anything out. The reasons are listed at `AgentCatalogExclusionReason`.

Generated commands register last and take only free names, so a hand-written command needs no list of reserved names. `MODEM_CATALOG_FILE` replaces the specification during development. A bad file fails the commands that need it, never falls back, and leaves the rest working.

## MCP

`src/mcp/mcp-client.ts` is a small JSON-RPC client over Streamable HTTP, not a library. The session's `fetch` already handles credentials, which a library would want to own, and the CLI needs bounded reads, its own error codes and none of the other transports.

The cost is the protocol version. The client requests `2025-06-18` and accepts `2025-11-25`, `2025-06-18` and `2025-03-26`. A server that stops serving these gives `CLI_MCP_PROTOCOL_UNSUPPORTED`. `src/mcp/mcp-client.real-server.test.ts` runs the client against the reference server library, in both cases.

- **Tools are never hard-coded**, except the four `modem_agent_*` tools behind `modem ask`.
- **Confirmation follows the annotations.** Only `readOnlyHint: true` runs without `--yes`, and a tool without annotations counts as destructive, as the MCP specification says. The annotations decide what the CLI asks, never what the server allows.
- **`modem ask` needs no `--yes`.** Typing the question is the confirmation. Failed polls are retried with growing pauses (1 to 15 seconds, or `Retry-After`) until `--timeout`. A `Retry-After` that ends later stops the wait at once.
- **A refused credential is not a sign-in problem.** When the MCP server refuses a sign-in the API accepts, signing in again would loop, so the error offers no next step.

### Host configuration

`mcp install` writes a URL and never a credential; the host signs in itself. `--scope` is required, because a default would write into whatever directory the command ran in.

**Ownership.** The CLI changes an entry named `modem` only when it holds nothing beyond what the CLI writes. Anything more, such as headers or a command, is a conflict and is left alone.

**Edits** change only the entry's own text, so formatting, comments and file mode survive. The result is parsed again before it is written, and a file that changed meanwhile is left alone. A file that cannot be parsed, or edited without changing something else, is refused. `uninstall` deletes a file that it leaves empty.

**Claude Code at user scope** keeps its servers in a file it rewrites while it runs. The CLI reads that file but changes it only by running `claude mcp add` and `claude mcp remove`, then reads it again. The file's layout is not a documented interface: when it cannot be read, the result is `manual`, and when it does not show the change, `unconfirmed`.

## Skill

`skill install` copies the skill, because a package can move (an `npx` cache does) and leave a link dangling. A marker file records the CLI version and a hash of the files. The CLI replaces or removes a copy only while the hash matches, so an edited copy is never lost.

## Telemetry

Ten events show where setup stalls. Only setup commands send them.

- A strict schema in `src/telemetry/onboarding-telemetry.ts` fixes what is sent. No field can hold free text, and an event that does not fit is dropped.
- `run_id` links the events of one setup. It is kept in `~/.modem/telemetry.json` and ends with `setup_completed`, or a week after it started.
- It cannot change a command. Events are sent in the background, each limited to 1.5 seconds, and the first failure stops them for that invocation.
- The sign-in link carries `run_id`, so that a signup can be matched to the setup it came from. It does so only on the dashboard's own origin.

## Tests

One fake, `src/testing/fake-modem.ts`, stands in for Modem and the sign-in service. Contract tests inject its `fetch`; end-to-end tests run the built executable against it on localhost. The suites are listed in [the testing rules](../.agents/rules/testing.md).

They cannot show:

- how the deployed API, MCP server and sign-in service behave where they differ from the fake, such as a status code, a refusal or the timing of a long poll
- that a coding agent completes its own sign-in to the MCP server; `pnpm test:hosts` shows only that it reads the entry
- that a browser opens
- Windows, where nothing is run

## Open questions

- `modem commands list` covers generated commands only. Hand-written ones are in `--help` and the skill.
- The API answers 501 to `topics merge`, which still has a command because the specification has the operation.
