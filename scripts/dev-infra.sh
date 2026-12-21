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

docker compose -f compose.test.yml up -d --wait

export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@127.0.0.1:5433/frostslot_test}"
bun --bun ./packages/db/node_modules/.bin/prisma migrate deploy --config ./packages/db/prisma.config.ts
bun run ./packages/db/src/seed.ts
