# @modem-dev/cli

[Modem](https://modem.ai) from the terminal, for people and for coding agents: set up an organization,
ask the Modem agent about your customers, and query or update topics, companies and people.

```bash
npm install --global @modem-dev/cli
modem init                                                 # sign in and set up
modem ask "Which customers asked about SSO this month?"
```

Product documentation is at [modem.ai/docs](https://modem.ai/docs).

## Install

You need Node.js 22.13 or newer and a Modem account; [modem.ai](https://modem.ai) is where to get one.

```bash
npm install --global @modem-dev/cli
modem --version
```

Install it globally rather than running it through `npx`: the commands the CLI prints for you to run next all
start with `modem`.

Upgrading from 0.2.0? The [changelog](https://github.com/modem-dev/cli/blob/main/CHANGELOG.md) lists the breaking changes and how to migrate.

## Set up

```bash
modem init      # sign in, connect an integration, and set up your coding agent
modem status    # where setup stands and what to do next
```

On a terminal, `modem init` signs you in, then shows a list at each step: the integrations you can connect, and
the coding agents it found on this machine for the Modem skill and the MCP server. Each list opens with its
suggestion ticked, so Enter accepts it; space changes a row and Esc skips the step. It is safe to run again.
Anywhere else it changes no setup and prints a [guide for a coding agent](https://github.com/modem-dev/cli/blob/main/skills/modem-cli/references/agent-setup.md): tell your agent "run
`modem init` and follow it".

## Commands

| Command                                                  | What it does                                                          |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| `modem init`                                             | Set up interactively, or print the agent guide                        |
| `modem status`                                           | Sign-in, organization, integrations, MCP server, skill, and next step |
| `modem auth login` / `status` / `logout`                 | Sign in, see who is signed in, sign out                               |
| `modem org switch`                                       | Sign in again and pick another organization                           |
| `modem profile list` / `show` / `add` / `use` / `remove` | Separate sign-ins for separate Modem deployments                      |
| `modem integrations list` / `connect <slug>`             | See integrations and connect one                                      |
| `modem ask "<question>"`                                 | Ask the Modem agent                                                   |
| `modem mcp tools` / `describe` / `call`                  | Use the Modem MCP server's tools                                      |
| `modem mcp install` / `uninstall` / `status`             | Register the MCP server with Claude Code, Cursor or Codex             |
| `modem skill install` / `uninstall` / `status` / `path`  | The bundled agent skill                                               |
| `modem <resource> <action>`                              | Public API commands: `topics`, `companies`, `people` and more         |
| `modem commands list`, `modem describe`                  | Discover the public API commands                                      |
| `modem api <METHOD> <path>`                              | Send any API request                                                  |

Add `--help` to any command for its options.

## Sign in

```bash
modem auth login
```

The CLI asks for your email and prints a link, which it also opens when you are at a terminal.
On that page you sign in, or create an account with that email if you are new to Modem, pick an organization
and approve. The page shows a code; type it into the CLI. Every
command then acts in that organization. `modem org switch` signs you in again to pick another.

An agent or script that cannot type into a prompt uses two steps:

```bash
modem auth login --email ada@example.com --no-wait --json    # returns verification_url
modem auth login --resume --code BCDF-GHJK --json            # the code the page shows
```

The sign-in is stored in `~/.modem/credentials.json`, readable only by you, and renews itself. It is sent only to
the Modem API and MCP server it was made for and to the sign-in service that issued it. `modem auth logout` ends
it on the server and deletes it. If the server cannot be reached, `modem auth logout --local` deletes it from this
machine only, and it stays valid on the server until it expires.

In CI, set `MODEM_API_KEY` to an organization API key. It is used instead of a stored sign-in and never stored.

## Connect an integration

```bash
modem integrations list
modem integrations connect slack
```

An organization admin connects it in the browser. The command prints the link and waits until Modem reports the
integration connected; `--no-wait` returns the link at once. On a terminal, `modem integrations connect` with no
name lists the ones you can connect.

## Ask the Modem agent and use MCP tools

```bash
modem ask "Which customers asked about SSO this month?"
modem ask "Which of those are on the enterprise plan?" --conversation <id>
```

A run spends agent credits. Ctrl-C or `--timeout` stops the waiting, not the run, and prints the commands that
resume and cancel it.

```bash
modem mcp tools
modem mcp describe update_topic
modem mcp call modem_docs --input '{"query":"webhooks"}'
modem mcp call update_topic --input @change.json --dry-run
modem mcp call update_topic --input @change.json --yes
```

A tool that the server marks read-only runs at once. Any other asks first at a terminal, and elsewhere needs
`--yes`. `--dry-run` checks the input without calling the tool.

### Give your coding agent access

```bash
modem mcp install --host claude --scope project
modem mcp install --host cursor --scope user
modem mcp install --host codex --scope user       # Codex has user scope only
modem skill install --host claude --scope user    # or agents, codex, cursor, gemini
modem skill install --host claude,cursor --scope user
modem skill install                               # on a terminal: pick from the agents found
modem mcp install                                 # the same, for the MCP server
```

`mcp install` writes only the server's URL to the host's configuration; the host signs in by itself. For Claude
Code at user scope, the CLI runs `claude mcp add` for you, or prints the command with `--print`. An entry named
`modem` that the CLI did not write is left alone.

`skill install` copies a guide to these commands that agents load. After you upgrade the CLI, `modem status` says
when a copy is outdated and gives one command that updates them all. `--host` takes several agents separated by
commas. A copy you have edited is not replaced.

`modem mcp uninstall` and `modem skill uninstall` take the same options and undo each.

## Use the API

The resource commands cover the public API:

```bash
modem commands list                  # every resource and its actions
modem describe topics list           # one command's input and output schemas
modem topics list --input '{"search":"billing","priorities":["high"]}'
modem topics update <topicId> --input '{"priority":"high"}' --dry-run
modem topics archive <topicId> --reason 'Duplicate topic'
modem topics url <topicId>           # its link in the dashboard
modem companies create --input '{"companies":[{"domain":"acme.example","name":"Acme"}]}'
```

`--input` is a JSON object, `@file`, or `-` for stdin, in the shape `modem describe` shows. `--dry-run` checks a
write without sending it. Lists return one page: use `--page` and `--limit`, `--all` for everything, or
`--format jsonl` to stream one record per line.

For anything else, `modem api` sends a request as you write it:

```bash
modem api GET /topics --query limit=10
modem api POST /companies --data '{"companies":[{"domain":"acme.example","name":"Acme"}]}'
```

The commands come from the API specification bundled with the CLI, so a new API resource gets a command when you
upgrade. `modem api` reaches it before that.

## Output and exit codes

On a terminal, results are text and failures go to stderr. In a pipe or a script, every command writes one JSON
envelope to stdout with `ok`, `data`, `meta` and `error`. `--json` and `--format text|json|pretty` choose.

```bash
modem topics list --jq '.data[] | {id, title}'    # needs jq
modem topics list --all --output-file topics.json # a new file; never replaces one
```

| Exit         | Meaning                                                                |
| ------------ | ---------------------------------------------------------------------- |
| `0`          | Success                                                                |
| `1`          | Runtime, network or server failure                                     |
| `2`          | Sign-in needed                                                         |
| `3`          | Usage error, invalid input, or refused                                 |
| `4`          | Not found                                                              |
| `5`          | Rate limited                                                           |
| `6`          | Still waiting on a person or a long run; the output says how to resume |
| `130`, `143` | Interrupted                                                            |

A failure often names the command to run next. One labelled `template:`, or with a part like `<code>`, needs that
part filled in first.

When a write fails without a clear answer, the failure shows an idempotency key. Run the same command again with
`--idempotency-key <key>`, and the change is not applied twice.

Error codes, retries, batch results and limits are in the
[command contract](https://github.com/modem-dev/cli/blob/main/skills/modem-cli/references/command-contract.md), which also ships in the package:
`modem skill path` prints where.

## Profiles

A profile is another Modem deployment with its own endpoints and sign-in:

```bash
modem profile add local --app-url http://localhost:3000 --api-url http://localhost:8787/v1 --mcp-url http://localhost:8788/mcp
modem --profile local auth login
modem profile use local        # make it the default for later commands
modem profile use default      # back to production
```

The active profile is `--profile`, then `MODEM_PROFILE`, then the one chosen with `modem profile use`, then
`default`. If a chosen profile is missing or damaged, commands fail instead of using another. To change a
profile's endpoints, remove it and add it again; sign it out first.

## Environment variables

Every variable the CLI reads:

| Variable                                                                | Effect                                                                                    |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `MODEM_API_KEY`                                                         | Organization API key, used instead of the stored sign-in. Also turns telemetry off        |
| `MODEM_PROFILE`                                                         | The profile to use without `--profile`                                                    |
| `MODEM_APP_URL`, `MODEM_API_URL`, `MODEM_MCP_URL`                       | Dashboard, API and MCP endpoints, over the profile's: `https`, or `http` on localhost     |
| `MODEM_AUTHKIT_DOMAIN`                                                  | The sign-in service to use instead of the one the API names                               |
| `MODEM_ORG_SLUG`                                                        | The organization in topic links, without `--org`. The default is the one you signed in to |
| `MODEM_CATALOG_FILE`                                                    | An OpenAPI file to build the resource commands from, instead of the bundled one           |
| `MODEM_TELEMETRY`, `DO_NOT_TRACK`                                       | `MODEM_TELEMETRY=0` or `DO_NOT_TRACK=1` turns [telemetry](#telemetry) off                 |
| `CLAUDECODE`, `CURSOR_AGENT`, `CODEX_SANDBOX`, `GEMINI_CLI`, `AI_AGENT` | Set by coding agents. `modem init` prints the guide, and prompts for confirmation are off |
| `CLAUDE_CONFIG_DIR`                                                     | Where Claude Code keeps its user configuration. The default is your home directory        |
| `CODEX_HOME`                                                            | Where Codex keeps `config.toml`. The default is `~/.codex`                                |
| `HOME`                                                                  | Where `~/.modem` and user-scope files are. The default is your account's home directory   |
| `NO_COLOR`                                                              | Set to anything, it leaves color out of the lists `modem init` draws                      |
| `TERM`                                                                  | With `dumb`, `modem init` asks on plain lines instead of drawing lists                    |

`jq` receives only `PATH`, `LANG`, `LC_ALL` and `LC_CTYPE`.

## Telemetry

The setup commands tell Modem how far setup got: `init`, `auth login`, `org switch`, `integrations connect`,
`mcp install`, `skill install`, and `status` when it first finds a setup finished. No other command sends anything.

An event has a random id for this setup, the event's name, the CLI version, your operating system, and the coding
agent the CLI runs under. It can add an integration's slug, an agent's name, a CLI error code, and a few yes/no
values and counts. It never has a credential, command input or output, a name, an email address, a URL or a path.

The sign-in link carries the same id, version and agent name, and `utm_*` parameters that say it came from the
CLI. With telemetry off it carries none of these.

The CLI says so once, before the first event. `MODEM_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off, and it is
always off with `MODEM_API_KEY`. A telemetry failure never changes a command's result.

## Troubleshooting

`modem status` reports what is set up and the next command to run. Start there.

| What you see                                     | What to do                                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Exit `2`, `CLI_AUTH_REQUIRED`                    | Run `modem auth login`, or set `MODEM_API_KEY`                                                                 |
| `CLI_AUTH_REQUIRED` with reason `legacy_api_key` | 0.2.0 stored an API key in a file, which is no longer read. Put the key in `MODEM_API_KEY`, or sign in         |
| `CLI_SIGN_IN_UNAVAILABLE`                        | This deployment has no browser sign-in. Set `MODEM_API_KEY`                                                    |
| Exit `6`                                         | Nothing failed: a person or a run is not finished. Run the command in `next_steps`                             |
| An agent's shell kills a waiting command         | Pass a `--timeout` shorter than the shell's limit; the command then exits `6` with the command that resumes it |
| `CLI_HOME_REQUIRED`                              | Set `HOME`. With `MODEM_API_KEY` a sign-in needs no home directory                                             |
| `--jq` fails to start                            | Install [jq](https://jqlang.org); the CLI runs the one on your `PATH`                                          |

The stored sign-in is `~/.modem/credentials.json`. `modem auth logout` removes it.

## Help

- Bugs and feature requests: [GitHub issues](https://github.com/modem-dev/cli/issues). Include `modem --version`
  and the failure's JSON (`--json`).
- Questions about Modem or your account: [support@modem.ai](mailto:support@modem.ai).
- Security problems: do not open an issue; see [SECURITY.md](https://github.com/modem-dev/cli/blob/main/SECURITY.md).

## Contributing

[CONTRIBUTING.md](https://github.com/modem-dev/cli/blob/main/CONTRIBUTING.md) has the setup and the checks a change must pass.

## License

[MIT](https://github.com/modem-dev/cli/blob/main/LICENSE)
