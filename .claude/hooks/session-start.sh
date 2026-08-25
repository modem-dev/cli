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

# Materialize Codex credentials into the file Codex reads (~/.codex/auth.json).
# This lives in the SessionStart hook, not the cloud setup script, on purpose:
#   - Cloud setup scripts run BEFORE the session env is populated, so
#     $CODEX_AUTH_JSON is empty there (anthropics/claude-code#63541).
#   - Setup scripts are cached ~7 days, so a token written there goes stale.
# SessionStart hooks run every session with the session's env vars available,
# so the credential is always present and fresh. Inert for anyone whose
# environment does not set CODEX_AUTH_JSON. The sed strips a stray
# "CODEX_AUTH_JSON=" prefix if the secret was double-wrapped (no-op otherwise).
if [ -n "${CODEX_AUTH_JSON:-}" ]; then
    mkdir -p "$HOME/.codex" && chmod 700 "$HOME/.codex"
    # umask 077 in a subshell so the redirect creates auth.json owner-only from
    # the start. Writing then chmod'ing would leave a brief window where the
    # credential is group/other readable under a permissive session umask.
    ( umask 077; printf '%s' "$CODEX_AUTH_JSON" | sed '1s/^CODEX_AUTH_JSON=//' > "$HOME/.codex/auth.json" )
fi
