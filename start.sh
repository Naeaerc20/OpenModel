#!/usr/bin/env bash
# Start the OpenModel stack. Run ./setup.sh first if you've never
# provisioned keys.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

if [[ ! -s data/proxy-claude/keys.txt && ! -s data/proxy-codex/keys.txt ]]; then
  echo "No keys configured. Run ./setup.sh first." 1>&2
  exit 1
fi

if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then COMPOSE="docker-compose"
else
  echo "docker compose is not installed" 1>&2
  exit 1
fi

$COMPOSE up -d
$COMPOSE ps
