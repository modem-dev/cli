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
    codex_home="$HOME/.codex"
    codex_auth="$codex_home/auth.json"
    # A pre-planted symlink at either the directory or the file would redirect the
    # credential outside the owner-only path, so refuse rather than follow it.
    # Checked again after mkdir: the link could be planted in between.
    reject_codex_links() {
        if [ -L "$codex_home" ] || [ -L "$codex_auth" ]; then
            echo "session-start: refusing to write Codex credentials through a symlinked path" >&2
            exit 1
        fi
    }
    reject_codex_links
    mkdir -p "$codex_home" && chmod 700 "$codex_home"
    reject_codex_links
    # mktemp creates an owner-only file with an unpredictable name, so the credential is
    # never group/other readable under a permissive session umask and no reader ever sees
    # a half-written auth.json: it appears whole through the atomic rename.
    codex_tmp="$(mktemp "$codex_home/auth.json.XXXXXXXXXXXX")"
    printf '%s' "$CODEX_AUTH_JSON" | sed '1s/^CODEX_AUTH_JSON=//' > "$codex_tmp"
    chmod 600 "$codex_tmp"
    mv -f "$codex_tmp" "$codex_auth"
fi
