#!/bin/sh
# Entrypoint for the indexer container. Installs deps and generates code
# on first boot, then hands off to envio. Kept idempotent so `docker
# compose restart` is cheap and a crash-loop does not reinstall forever.
set -eu

cd /app/apps/indexer

export PNPM_HOME=/pnpm-store
export PATH="$PNPM_HOME:$PATH"

if ! command -v pnpm >/dev/null 2>&1; then
  echo "[setup] installing pnpm"
  corepack enable >/dev/null 2>&1 || npm i -g pnpm@10 --silent
fi

if [ ! -d node_modules ] || [ ! -x node_modules/.bin/envio ]; then
  echo "[setup] installing dependencies"
  pnpm install --config.confirmModulesPurge=false
fi

if [ ! -d generated ]; then
  echo "[setup] running codegen"
  node_modules/.bin/envio codegen --config "${ENVIO_CONFIG_FILE:-config.mainnet.usdc.yaml}"
fi

echo "[start] envio start"
exec node_modules/.bin/envio start --config "${ENVIO_CONFIG_FILE:-config.mainnet.usdc.yaml}"
