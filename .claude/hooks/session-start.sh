#!/bin/bash
# SessionStart hook for Claude Code on the web.
# Installs dependencies so tests, typecheck, and linters work in remote sessions.
# Mirrors the setup used by .github/workflows/ci.yml.
set -euo pipefail

# Only run in the remote (Claude Code on the web) environment.
if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
    exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || echo .)}"

# Activate the pnpm version pinned in package.json's "packageManager" field.
corepack enable >/dev/null 2>&1 || true

# Install dependencies against the committed lockfile (matches CI).
# Idempotent: safe to re-run; pnpm no-ops when the store is already up to date.
pnpm install --frozen-lockfile
