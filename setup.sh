#!/usr/bin/env bash
# OpenModel — interactive first-time setup.
#
# Verifies prerequisites, asks for API keys for each provider (Claude
# and/or Codex/GPT), writes data/proxy-{claude,codex}/keys.txt and .env,
# builds the images, and brings the stack up. Safe to re-run.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

bold()   { printf "\033[1m%s\033[0m\n" "$*"; }
ok()     { printf "\033[32m✓\033[0m %s\n" "$*"; }
warn()   { printf "\033[33m!\033[0m %s\n" "$*"; }
err()    { printf "\033[31m✗\033[0m %s\n" "$*" 1>&2; }
ask()    { printf "\033[36m?\033[0m %s " "$*"; }
hint()   { printf "  \033[2m%s\033[0m\n" "$*"; }
section() {
  echo
  printf "\033[1;36m──── %s ─────────────────────────────\033[0m\n" "$*"
  echo
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { err "missing command: $1"; return 1; }
}

bold "OpenModel — setup"
echo "  Two-engine reasoning console: Claude Opus 4.7 + OpenAI GPT-5.5."
echo "  Both routed through a freemodel rotating proxy."
echo

# ─── 1. prerequisites ───────────────────────────────────────────────
require_cmd docker || { err "Install Docker first: https://docs.docker.com/get-docker/"; exit 1; }
COMPOSE=""
if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  err "Neither 'docker compose' nor 'docker-compose' is available."
  exit 1
fi
ok "docker  → $(docker --version | sed 's/^Docker version //')"
ok "compose → $($COMPOSE version --short 2>/dev/null || $COMPOSE -v 2>/dev/null | head -1)"

if ! docker info >/dev/null 2>&1; then
  err "Docker daemon is not reachable. Start Docker and re-run."
  exit 1
fi

# ─── 2. data dirs ───────────────────────────────────────────────────
mkdir -p data/proxy-claude data/proxy-codex data/claude-home

# ─── 3. API keys ────────────────────────────────────────────────────
# freemodel issues a single token that works for both Claude
# (cc.freemodel.dev) and GPT/Codex (api.freemodel.dev). Ask once,
# then optionally collect additional tokens before writing them to
# both providers' keys.txt files.
CLAUDE_FILE="data/proxy-claude/keys.txt"
CODEX_FILE="data/proxy-codex/keys.txt"

section "freemodel API keys"
hint "Your freemodel token works for both Claude and GPT/Codex."
hint "It will be written to ${CLAUDE_FILE} and ${CODEX_FILE}."

if [[ -s "$CLAUDE_FILE" || -s "$CODEX_FILE" ]]; then
  existing_claude=$(grep -cE '^[^#[:space:]].*$' "$CLAUDE_FILE" 2>/dev/null || echo 0)
  existing_codex=$(grep -cE '^[^#[:space:]].*$' "$CODEX_FILE" 2>/dev/null || echo 0)
  ok "Found existing key(s): claude=${existing_claude}, codex=${existing_codex}."
  ask "Replace them? [y/N]"
  read -r ans
  replace="${ans:-N}"
else
  replace="y"
fi

if [[ "$replace" =~ ^[yY] ]]; then
  TMP_KEYS="$(mktemp)"
  trap 'rm -f "$TMP_KEYS"' EXIT

  ask "freemodel token>"
  read -r first_key
  if [[ -n "$first_key" && ! "$first_key" =~ ^# ]]; then
    printf '%s\n' "$first_key" >> "$TMP_KEYS"
  fi

  while true; do
    ask "Add another token? [y/N]"
    read -r more
    [[ ! "${more:-N}" =~ ^[yY] ]] && break
    ask "freemodel token>"
    read -r extra_key
    [[ -z "$extra_key" ]] && continue
    [[ "$extra_key" =~ ^# ]] && continue
    printf '%s\n' "$extra_key" >> "$TMP_KEYS"
  done

  count=$(grep -cE '^[^#[:space:]].*$' "$TMP_KEYS" || true)
  if [[ "$count" -lt 1 ]]; then
    err "No tokens provided. Re-run setup.sh."
    exit 1
  fi

  install -m 600 "$TMP_KEYS" "$CLAUDE_FILE"
  install -m 600 "$TMP_KEYS" "$CODEX_FILE"
  rm -f "$TMP_KEYS"
  trap - EXIT
  ok "Stored ${count} token(s) for both providers (chmod 600)."
fi

if [[ ! -s "$CLAUDE_FILE" || ! -s "$CODEX_FILE" ]]; then
  err "Missing keys file for one or both providers. Re-run setup.sh."
  exit 1
fi

# ─── 4. .env ────────────────────────────────────────────────────────
section "Environment"
if [[ ! -f .env ]]; then
  cp .env.example .env
  ok "Created .env from .env.example."
fi

read_env_value() { grep -E "^${1}=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }
write_env_value() {
  local k="$1" v="$2"
  if grep -qE "^${k}=" .env; then
    awk -v k="$k" -v v="$v" 'BEGIN{FS=OFS="="} $1==k{$0=k"="v} {print}' .env > .env.tmp \
      && mv .env.tmp .env
  else
    printf '%s=%s\n' "$k" "$v" >> .env
  fi
}

CURRENT_PORT="$(read_env_value UI_PORT)"
CURRENT_PORT="${CURRENT_PORT:-9090}"
ask "UI port [${CURRENT_PORT}]:"
read -r port_ans
NEW_PORT="${port_ans:-$CURRENT_PORT}"
if ! [[ "$NEW_PORT" =~ ^[0-9]+$ ]] || (( NEW_PORT < 1 || NEW_PORT > 65535 )); then
  err "Invalid port: $NEW_PORT"
  exit 1
fi
write_env_value UI_PORT "$NEW_PORT"

ask "Set an admin token to protect the in-UI keys panel? (empty = local trust)"
read -r admin_tok
write_env_value ADMIN_TOKEN "${admin_tok:-}"

ok "UI port: ${NEW_PORT}. Admin token: $( [[ -n "${admin_tok:-}" ]] && echo "(set)" || echo "(disabled)")."

if command -v ss >/dev/null 2>&1; then
  if ss -ltnH 2>/dev/null | awk '{print $4}' | grep -qE "(^|:)${NEW_PORT}$"; then
    warn "Host port ${NEW_PORT} appears to be in use already."
  fi
fi

# ─── 5. build & start ───────────────────────────────────────────────
section "Building images"
$COMPOSE build

section "Starting stack"
$COMPOSE up -d

section "Waiting for health"
URL="http://127.0.0.1:${NEW_PORT}/api/health"
for i in {1..60}; do
  if curl -fsS "$URL" >/dev/null 2>&1; then
    ok "Service healthy on ${URL}"
    echo
    bold "Ready → http://localhost:${NEW_PORT}"
    echo
    hint "Logs:  $COMPOSE logs -f"
    hint "Stop:  ./stop.sh   (or  $COMPOSE down)"
    hint "Edit keys later: in-UI Settings → API Keys, or rewrite data/proxy-*/keys.txt"
    exit 0
  fi
  sleep 1
done

err "Service did not become healthy in 60s. Recent logs:"
$COMPOSE logs --tail=60
exit 1
