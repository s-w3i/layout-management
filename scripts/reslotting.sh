#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x .tools/node/bin/node ]]; then
  export PATH="$PWD/.tools/node/bin:$PATH"
fi
export DATA_DIR="${DATA_DIR:-$PWD/.data}"
if [[ -L "$DATA_DIR" || -L "$DATA_DIR/reslotting" ]]; then
  echo "Use a local .data/reslotting directory for this checkout." >&2
  exit 1
fi
# The read-only baseline ships with the app. Each checkout owns its test state.
default_port=4317
if [[ -f .git ]]; then default_port=4328; fi
export PORT="${RESLOTTING_PORT:-$default_port}"
node scripts/check-port.mjs
if [[ ! -d node_modules ]]; then npm ci; fi
npm run build
# A planning database is only needed for an explicitly requested custom baseline.
if [[ -n "${1:-}" && ! -f "$DATA_DIR/reslotting/baseline/manifest.json" ]]; then
  if [[ -e "$DATA_DIR/reslotting/test.sqlite" ]]; then
    echo "Choose a fresh DATA_DIR for a custom baseline to preserve the existing trial." >&2
    exit 1
  fi
  python3 scripts/prepare-reslotting.py "$1"
fi
exec node dist-server/server/index.js
