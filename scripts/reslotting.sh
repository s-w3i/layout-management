#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x .tools/node/bin/node ]]; then
  export PATH="$PWD/.tools/node/bin:$PATH"
fi
if [[ -L .data || -L .data/reslotting ]]; then
  echo "Use a local .data/reslotting directory for this checkout." >&2
  exit 1
fi
# Each checkout owns its test state. A linked trial reads the main checkout's
# planning database only when preparing its first baseline.
export DATA_DIR="$PWD/.data"
default_port=4317
source_db="$DATA_DIR/app.sqlite"
if [[ -f .git ]]; then
  default_port=4328
  common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
  source_db="$(dirname "$common_dir")/.data/app.sqlite"
fi
export PORT="${RESLOTTING_PORT:-$default_port}"
node scripts/check-port.mjs
if [[ ! -d node_modules ]]; then npm ci; fi
npm run build
if [[ ! -f "$DATA_DIR/reslotting/baseline/manifest.json" ]]; then
  python3 scripts/prepare-reslotting.py "${1:-$source_db}"
fi
exec node dist-server/server/index.js
