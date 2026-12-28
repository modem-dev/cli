# Security policy

## Reporting a vulnerability

Email [security@modem.dev](mailto:security@modem.dev). Please do not open a public issue or pull request for a
security problem.

Include what you can of:

- the CLI version (`modem --version`), your operating system and Node.js version
- the command you ran and what happened, with credentials removed
- why you think it is a security problem, and how someone could use it

We will confirm that we received the report, tell you what we found, and say when a fix is released. Please give
us a reasonable time to fix the problem before you describe it publicly.

## Supported versions

Fixes go into the latest release of `@modem-dev/cli`. Upgrade with `npm install --global @modem-dev/cli@latest`.

## Scope

This policy covers the code in this repository and the published `@modem-dev/cli` package. For the Modem service
itself (the API, the dashboard, the MCP server), use the same address.
