#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x .tools/node/bin/node ]]; then
  export PATH="$PWD/.tools/node/bin:$PATH"
fi
if [[ ! -f .git || -L .data || -L .data/reslotting ]]; then
  echo "Launch from a linked worktree with its own .data folder." >&2
  exit 1
fi
# No inherited paths or ports from a running production server.
export DATA_DIR="$PWD/.data"
export PORT="${RESLOTTING_PORT:-4328}"
node scripts/check-port.mjs
if [[ ! -d node_modules ]]; then npm ci; fi
npm run build
if [[ ! -f "$DATA_DIR/reslotting/baseline/manifest.json" ]]; then
  python3 scripts/prepare-reslotting.py "${1:-../layout_generator/.data/app.sqlite}"
fi
exec node dist-server/server/index.js
