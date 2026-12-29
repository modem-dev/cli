/**
 * The setup guide `modem init` prints for a coding agent.
 *
 * It is instructions, not state: printing it changes no setup and needs no sign-in. The same
 * text ships as `skills/modem-cli/references/agent-setup.md`; a test keeps the two identical.
 */
export const AGENT_SETUP_GUIDE = `# Set up Modem from a coding agent

Modem is a CRM for software teams. It gathers customer conversations from chat, support tools and
issue trackers into topics, companies and people. This guide takes you, a coding agent, from an
installed \`modem\` CLI to a working setup. A person must approve the sign-in and each integration in
a browser; you relay links and wait.

## Rules

- Run every command with \`--json\`. The result is one JSON envelope on stdout: \`ok\`, \`data\`, and on
  failure \`error.code\`, \`error.message\` and often \`next_steps[0].argv\`, the command to run next.
- Run an \`argv\` as an array of arguments. One that contains \`<...>\`, such as \`<code>\`, is a template:
  replace the placeholder first. Any other runs as it is.
- Exit codes: 0 success, 1 runtime failure, 2 sign-in needed, 3 usage or refused, 4 not found,
  5 rate limited, 6 still waiting on a person or a long run (resume with \`next_steps[0].argv\`).
- Never ask the person for a password, token or API key, and never read or print anything under
  \`~/.modem/\` (the sign-in; a named profile's is in \`~/.modem/profiles/<name>/\`). Sign-in happens
  in their browser.
- A printed link, or exit 0 from a \`--no-wait\` command, is not evidence that the person finished.
  Only \`modem status\`, \`modem auth status\` and \`modem integrations list\` are evidence.
- Check before you act: every step below is safe to repeat, except creating an automation in step 6.

## 1. See where setup stands

    modem status --json

\`data.ready\` is true when the sign-in works, at least one integration is connected and the MCP server
does not refuse the sign-in.
\`data.next_steps\` lists what is left, in order. Skip any step below that is already done.

## 2. Sign in and pick the organization

Sign-in is WorkOS Agent Registration (https://api.modem.dev/auth.md); you never see a password or a
token. Ask the person for their email: the one they sign in to Modem with, or the one to sign up
with if they are new. Then:

    modem auth login --email <email> --no-wait --json

Give the person \`data.verification_url\`. On that page they sign in to Modem, or create an
account with that email and their first organization, pick the organization you will act in, and
approve. The page then shows a code like \`BCDF-GHJK\`. Ask them to read it back to you, then finish:

    modem auth login --resume --code <code> --json

Exit 0 with \`data.status: "signed_in"\` means done: \`data.organization\` is the organization they
picked, and every later command acts in it. Exit 6 (\`CLI_LOGIN_PENDING\`) means not yet, and
\`error.details.waiting_for\` says why: \`approval\` (they have not approved; ask them to, then run
the same command again), \`organization_selection\` (they must open the link again and pick an
organization), or \`code\` (the link lapsed and a new one is in \`error.details.verification_url\`:
relay it and ask for the new code). \`CLI_LOGIN_CODE_INVALID\` means the code did not match: ask
again. A link lasts five minutes; after that, \`modem auth login --resume --json\` without a code
prints a new one. \`CLI_LOGIN_EXPIRED\`, \`CLI_LOGIN_DENIED\` or \`CLI_LOGIN_ALREADY_CLAIMED\` means
start over from the first command. \`CLI_SIGN_IN_RATE_LIMITED\` means wait
\`error.details.retry_after_seconds\`. A person at a terminal can run \`modem auth login\`, which asks
for the email and the code itself.

## 3. Work in another organization (only when asked)

    modem org switch --no-wait --json

This is a new sign-in for the same email: relay the link the same way, and the person picks the other
organization on the page. Finish it with \`modem auth login --resume --code <code> --json\`. The stored
sign-in keeps working until the new one is complete, and is revoked once it is.

## 4. Connect an integration

    modem integrations list --json

Each row has \`slug\`, \`state\` (\`connected\`, \`not-connected\`, \`available\`, \`locked\`) and, when it can be
connected, \`connectUrl\`. Ask the person which source of customer conversations to connect, then:

    modem integrations connect <slug> --no-wait --json

Give them \`data.connect_url\`. Only an organization admin can connect; if \`data.warning\` says the
person is not one, the link has to go to an admin. Then wait for Modem to report the connection:

    modem integrations connect <slug> --no-open --timeout 60 --json

Exit 0 with \`data.status: "connected"\` means done. Exit 6 (\`CLI_INTEGRATION_CONNECT_PENDING\`) means
not yet: to keep waiting, run \`next_steps[0].argv\` with \`--json\`, which keeps your \`--timeout\`, so
keep that under your shell's per-command time limit; or report it as pending and move on. A
\`locked\` integration needs a plan upgrade and cannot be connected from here.

## 5. Install the Modem skill and MCP server for yourself (optional, reversible)

    modem skill install --scope project --host <agents|claude|codex|cursor|gemini> --json
    modem mcp install --host <claude|cursor|codex> --scope <project|user> --json

The skill is a copy of documentation bundled with the CLI; after the CLI is upgraded, \`modem status\` says
when the copy is outdated, and the same command updates it. \`mcp install\` writes only the server URL
into the host's configuration, never a credential; the host signs in on first use. For Claude Code
at user scope it runs \`claude\` for you and lists the commands it ran in \`data.ran_argv\`. If it
answers \`state: "manual"\`, nothing was run: run \`data.manual_argv\` instead. If it answers
\`state: "unconfirmed"\`, run \`data.manual_argv\` to check before saying it is registered. Undo with
\`modem skill uninstall --scope <scope> --host <host>\` and
\`modem mcp uninstall --host <host> --scope <scope>\`, with the scope you installed at. Codex has user
scope only. Ask before changing a repository the person shares with others.

## 6. Set up a first automation (optional)

An automation runs the Modem agent on a schedule or when an event happens, and each run spends
agent credits. Offer to set one up; skip this step if the person declines.

    modem automation-templates list-templates --json

Each row has \`slug\`, \`name\`, \`subtitle\` and \`requiredIntegrations\`. Show the person a few whose
required integrations are connected, or take their own description of what to automate. For a
template, read its \`prompt\`, \`schedule\`, \`modelLevel\` and \`outputChannels\`:

    modem automation-templates get-template <slug> --json

You create the automation through the Modem MCP server, as the person. If \`modem mcp tools --json\`
does not list \`create_automation\` and \`list_automations\`, stop and tell the person. List what exists
first; when an automation already does the job, offer to keep it instead of adding another:

    modem mcp call list_automations --json

Ask the person only what they must decide: where results go, their IANA timezone (such as
\`America/New_York\`) if you do not know it, and the schedule if they want another one. Then write the
input to a file with \`name\`, \`timezone\`, \`schedule\` and \`prompt\`. From a template, copy its \`prompt\`,
\`schedule\`, \`modelLevel\` and \`outputChannels\` (Modem does not copy them for you) and set
\`sourceDefaultTaskSlug\` to its slug. From a description, write a prompt that holds everything a run
needs. \`outputChannels\` is a list of \`{ "channel", "mode", "destinations" }\`: mode \`specific\` needs
\`destinations\` (Slack channel ids, which \`modem channels list --json\` gives as \`sourceChannelId\`, or
email addresses), \`any\` lets the run choose, and leaving the field out lets each run decide.

What the person chose replaces what the template says. When they name where results go, write one
\`outputChannels\` entry with mode \`specific\` and their destination, and drop the template's entries: a
template's \`any\` would let a run post somewhere else. When they give a schedule, use theirs. Before you
create anything, tell the person the destination, schedule and timezone in the file, and go on only
when they agree. Read the schema, check the input, then create:

    modem mcp describe create_automation --json
    modem mcp call create_automation --input @<file> --dry-run --json
    modem mcp call create_automation --input @<file> --yes --json

A repeat call creates a second automation, so never retry a create that may have succeeded: run
\`list_automations\` again and look for it. An error saying the person or the organization already has
an automation from this template means it exists. Report the automation as created only once
\`list_automations\` shows it, with its name, its schedule in plain words, where it sends output and
\`https://app.modem.dev/<org-slug>/automations/<id>\` (the slug is in \`modem auth status --json\`);
otherwise report it as pending.

## 7. Confirm and use it

    modem status --json
    modem ask "What are customers asking about this week?" --json

\`modem ask\` sends one question to the Modem agent and waits for the answer (it spends agent
credits). \`modem commands list\` and \`modem mcp tools\` list everything else you can do.

## Non-interactive environments (CI)

Set \`MODEM_API_KEY\` to an organization API key. No sign-in or organization step applies; an API
key is bound to one organization. The CLI never stores an API key on disk.

## What the CLI reports about setup

The setup commands above send Modem small events (which step ran, the CLI version, the OS,
which coding agent, an integration slug) so Modem can see where setup stalls. No command input or
output, names or paths are sent. The CLI says so once on stderr. \`MODEM_TELEMETRY=0\` or
\`DO_NOT_TRACK=1\` turns it off; with \`MODEM_API_KEY\` it is always off.
`;
