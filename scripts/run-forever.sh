#!/usr/bin/env bash
# Keeps the agent alive on a Linux VPS: restarts 30s after any crash.
#   bash scripts/run-forever.sh          (dry-run)
#   bash scripts/run-forever.sh --live   (real trading)
# Tip: run inside tmux (`tmux new -s delphium`) so it survives SSH disconnects.
cd "$(dirname "$0")/.." || exit 1

while true; do
  echo ""
  echo "[run-forever] starting Delphium $* at $(date -Is)"
  npx tsx src/index.ts "$@"
  echo "[run-forever] agent exited with code $? - restarting in 30s (Ctrl+C to stop)"
  sleep 30
done
