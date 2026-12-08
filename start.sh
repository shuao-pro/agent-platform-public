#!/usr/bin/env bash
# 一键启动 —— macOS / Linux。参数原样转给 bin/start.mjs（--check / --port / 计划名…）。
# 双击不可用时用：./start.sh；Windows 用 start.cmd。
set -euo pipefail
cd "$(dirname "$0")"

NODE_BIN="${AP_NODE:-}"
if [ -z "$NODE_BIN" ] && command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
fi
for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
  if [ -z "$NODE_BIN" ] && [ -x "$candidate" ]; then NODE_BIN="$candidate"; fi
done
if [ -z "$NODE_BIN" ]; then
  echo "start: node not found — install Node.js 24+ or set AP_NODE" >&2
  exit 1
fi

exec "$NODE_BIN" bin/start.mjs "$@"
