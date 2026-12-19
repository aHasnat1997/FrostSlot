# Production image for the FrostSlot server & worker.
# Build from the repository root so workspace packages resolve:
#   docker build -f apps/server/Dockerfile .

FROM oven/bun:1 AS base
WORKDIR /app

FROM base AS builder
ARG DATABASE_URL="postgresql://build:build@localhost:5432/build"
ENV NX_DAEMON=false
COPY . .
RUN if [ -f bun.lock ]; then bun install --frozen-lockfile; else bun install; fi
RUN bun run --filter server build

# Production dependencies of the server workspace, without dev dependencies.
FROM base AS deps
COPY . .
RUN bun -e 'const fs = require("fs"); \
  const dirs = ["apps", "packages"].filter((root) => fs.existsSync(root)) \
    .flatMap((root) => fs.readdirSync(root).map((name) => root + "/" + name)); \
  for (const dir of [".", ...dirs]) { \
    const file = dir + "/package.json"; \
    if (!fs.existsSync(file)) continue; \
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")); \
    for (const name of ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"]) delete pkg.scripts?.[name]; \
    fs.writeFileSync(file, JSON.stringify(pkg, null, 2)); \
  }'
RUN if [ -f bun.lock ]; then bun install --production --frozen-lockfile --filter server; else bun install --production --filter server; fi
RUN mkdir -p apps/server/node_modules

FROM oven/bun:1-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=5050
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=builder /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/docs/frostslot-seed.sql ./docs/frostslot-seed.sql
WORKDIR /app/apps/server
EXPOSE 5050
CMD ["bun", "run", "dist/index.mjs"]
