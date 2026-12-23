#!/usr/bin/env bash
set -euo pipefail

FC_DATA="${FIGCRAFT_SERVER_DATA:-/data/figcraft}"
FC_BIN="${FIGCRAFT_SERVER_BIN:-/usr/local/bin/figcraft-server}"
mkdir -p "$FC_DATA"

PUBLIC_URL_CLEAN="${PUBLIC_URL:-http://localhost:3000}"
PUBLIC_URL_CLEAN="${PUBLIC_URL_CLEAN%/}"

if [ -z "${WS_PUBLIC_URL:-}" ]; then
  if [[ "$PUBLIC_URL_CLEAN" == https://* ]]; then
    WS_PUBLIC_URL="wss://${PUBLIC_URL_CLEAN#https://}/ws/"
  else
    WS_PUBLIC_URL="ws://${PUBLIC_URL_CLEAN#http://}/ws/"
  fi
fi
export WS_PUBLIC_URL

FC_PID=""
NODE_PID=""

cleanup() {
  echo "[entrypoint] Shutting down..."
  if [ -n "$NODE_PID" ]; then
    kill -TERM "$NODE_PID" 2>/dev/null || true
    wait "$NODE_PID" 2>/dev/null || true
  fi
  if [ -n "$FC_PID" ]; then
    kill -TERM "$FC_PID" 2>/dev/null || true
    wait "$FC_PID" 2>/dev/null || true
  fi
}
trap cleanup SIGTERM SIGINT

echo "[entrypoint] Starting internal figcraft-server (data=${FC_DATA}, public=${WS_PUBLIC_URL})"
"$FC_BIN" \
  --listen 127.0.0.1:47900 \
  --data "$FC_DATA" \
  --public-url "$WS_PUBLIC_URL" &
FC_PID=$!

READY=0
for _ in $(seq 1 30); do
  if ! kill -0 "$FC_PID" 2>/dev/null; then
    echo "[entrypoint] ERROR: figcraft-server exited prematurely" >&2
    exit 1
  fi
  if "$FC_BIN" --listen 127.0.0.1:47900 healthcheck >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done

if [ "$READY" -ne 1 ]; then
  echo "[entrypoint] ERROR: figcraft-server did not become healthy in time" >&2
  cleanup
  exit 1
fi

echo "[entrypoint] Starting FigCraft Hub on port ${PORT:-3000}"
node /app/server/dist/index.js &
NODE_PID=$!

wait -n "$FC_PID" "$NODE_PID"
EXIT_CODE=$?
cleanup
exit "$EXIT_CODE"
