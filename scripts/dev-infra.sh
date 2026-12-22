#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ ! -f apps/server/.env ]; then
  cp apps/server/.env.example apps/server/.env
fi
if [ ! -f packages/db/.env ]; then
  cp packages/db/.env.example packages/db/.env
fi

if grep -q "frostslot_test\|:5433" apps/server/.env packages/db/.env 2>/dev/null; then
  echo "WARN: apps/server/.env or packages/db/.env still references frostslot_test (:5433)."
  echo "      Update them to frostslot_dev (:5434) and Redis (:6381) to isolate dev from QA tests."
fi

docker compose -f compose.dev.yml up -d --wait

export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@127.0.0.1:5434/frostslot_dev}"
bun --bun ./packages/db/node_modules/.bin/prisma migrate deploy --config ./packages/db/prisma.config.ts
bun run ./packages/db/src/seed.ts
