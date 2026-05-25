#!/usr/bin/env bash
# Stop and remove the stack containers (volumes are preserved).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then COMPOSE="docker-compose"
else
  echo "docker compose is not installed" 1>&2
  exit 1
fi

$COMPOSE down
