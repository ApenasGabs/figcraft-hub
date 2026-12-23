#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${FIGCRAFT_SERVER_DATA:-/data/figcraft}"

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

echo "[entrypoint] Starting internal figcraft-server (data=${FIGCRAFT_SERVER_DATA}, public=${WS_PUBLIC_URL})"
"${FIGCRAFT_SERVER_BIN:-/usr/local/bin/figcraft-server}" \
  --listen 127.0.0.1:47900 \
  --data "${FIGCRAFT_SERVER_DATA:-/data/figcraft}" \
  --public-url "${WS_PUBLIC_URL}" &
FC_PID=$!

cleanup() {
  echo "[entrypoint] Shutting down..."
  kill -TERM "$NODE_PID" 2>/dev/null || true
  kill -TERM "$FC_PID" 2>/dev/null || true
  wait "$NODE_PID" 2>/dev/null || true
  wait "$FC_PID" 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT

for _ in $(seq 1 30); do
  if "${FIGCRAFT_SERVER_BIN:-/usr/local/bin/figcraft-server}" --listen 127.0.0.1:47900 healthcheck >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo "[entrypoint] Starting FigCraft Hub on port ${PORT:-3000}"
node /app/server/dist/index.js &
NODE_PID=$!

wait -n "$FC_PID" "$NODE_PID"
EXIT_CODE=$?
cleanup
exit "$EXIT_CODE"
