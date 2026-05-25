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

# ─── 3. API keys per provider ───────────────────────────────────────
prompt_keys_for() {
  local provider="$1"   # claude | codex
  local label="$2"      # human label
  local file="data/proxy-${provider}/keys.txt"
  section "${label} API keys → ${file}"
  if [[ -s "$file" ]]; then
    local existing
    existing=$(grep -cE '^[^#[:space:]].*$' "$file" || true)
    ok "Found ${existing} existing key(s)."
    ask "Replace them? [y/N]"
    read -r ans
    if [[ ! "${ans:-N}" =~ ^[yY] ]]; then
      return 0
    fi
  fi
  hint "Paste one ${label} key per line. Empty line = done. Lines starting with '#' are ignored."
  hint "You can also skip a provider by pressing Enter without typing anything."
  : > "$file"
  chmod 600 "$file"
  while true; do
    ask "${label} key>"
    read -r line || break
    [[ -z "$line" ]] && break
    [[ "$line" =~ ^# ]] && continue
    printf '%s\n' "$line" >> "$file"
  done
  local count
  count=$(grep -cE '^[^#[:space:]].*$' "$file" || true)
  if [[ "$count" -lt 1 ]]; then
    warn "No ${label} keys captured. ${label} model will be unavailable until you add some."
    rm -f "$file"
  else
    ok "Stored ${count} ${label} key(s) (chmod 600)."
  fi
}

prompt_keys_for claude "Claude (Anthropic via cc.freemodel.dev)"
prompt_keys_for codex  "GPT/Codex (OpenAI via api.freemodel.dev)"

if [[ ! -s data/proxy-claude/keys.txt && ! -s data/proxy-codex/keys.txt ]]; then
  err "No keys provided for either provider. Re-run setup.sh."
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
