# FrostSlot — 1M-User Horizontal Scaling Blueprint

This document pairs **real single-host measurements** (from `bun run qa:load`) with the **horizontal scaling architecture** required to serve **1M simultaneous WebSocket users** and **1M peak edge requests/second** without ever violating FrostSlot's core guarantees (PostgreSQL source of truth, zero overselling, zero partial shipments, idempotency, single winning dispatcher decision).

> **Honesty note:** Single-host benchmarks below were run on one developer machine. We do **not** claim 1M RPS on a single laptop container — achieving 1M RPS requires horizontal fan-out across stateless API pods, sharded/clustered Redis, and partitioned PostgreSQL writes as detailed below.

---

## 1. Measured Single-Host Baseline (`packages/qa/reports/load-bench.json`)

Measured **2026-12-19** (`separate API & worker Bun processes dist/*.mjs + Docker PostgreSQL 16 + Redis 7`):

| Layer | Total Reqs | Concurrency | Throughput | p50 | p95 | p99 | Outcomes | Invariants |
|---|---:|---:|---:|---:|---:|---:|---|---|
| **Redis Lua Token Bucket** (`GET /api/trucks`, 1 exhausted browser client) | 2,000 | 100 | **14,353.3 RPS** | 4.44 ms | 26.30 ms | 43.78 ms | `10 × 200`, `1,990 × 429`, `0 × 5xx` | N/A (edge shed) |
| **Async BullMQ Peak Queue** (`POST /api/bookings/async` → 10 real slots) | 500 | 100 | **3,013.6 RPS** | 17.65 ms | 80.43 ms | 82.60 ms | `211 × 202`, `289 × 409`, `0 × 5xx` (drain `52.67 ms`) | **PASS** (`10` shipped, `0` oversold) |
| **Sold-Out Cache Fast-Path** (`POST /api/bookings`, 0 free slots) | 1,000 | 100 | **4,556.3 RPS** | 20.71 ms | 29.93 ms | 38.56 ms | `1,000 × 409`, `0 × 5xx` | **PASS** |

Additional concurrency metrics verified against real PostgreSQL + Redis (`bun run qa:concurrency`):

- **`TC-CON-01 x10`** (500 simultaneous 1-pallet bookings competing for 10 slots): `p50Max = 266.96 ms`, `p95Max = 318.37 ms`, `max = 321.46 ms`, `observedMaxInFlight = 500`, `10 × 201`, `490 × 409`, `0 × 5xx`.
- **`TC-CON-14`** (100 simultaneous dispatcher approvals): `p50 = 38.30 ms`, `p95 = 55.88 ms`, `max = 57.19 ms`, `1 × 200`, `99 × 409`, `0 × 5xx`.
- **`TC-PLN-PERF-01`** (50 alert → rescue-plan runs): `p50 = 78.07 ms`, `p95 = 103.36 ms`, `max = 105.78 ms` (60 s SLA).

---

## 2. Why This Architecture Scales Safely

### A. Real-Time Push (Zero Polling)
- All console `setInterval` polling was replaced with **Socket.IO** (`/socket.io`).
- Each API replica attaches `@socket.io/redis-adapter` and subscribes to Redis Pub/Sub channel `frostslot:realtime:events`.
- Committed mutations publish compact event notifications **after `COMMIT`**; API replicas debounce broadcasts (`50 ms`) so a 500-booking burst triggers a handful of pushed snapshots instead of 500 × N HTTP polls.
- Async booking outcomes (`booking:async_result`) are delivered only to room `client:${clientId}`.

### B. Atomic Per-Browser Token Bucket Shedding
- Implemented as a single atomic **Redis Lua script** (`TOKEN_BUCKET_LUA`):
  - **Capacity:** `10` tokens max per browser (`X-Client-Id`) — strictly capped so idle users never accumulate > 10.
  - **Cost:** `1` token per request.
  - **Refill:** `+1` token every `10 s` (computed deterministically from injectable `ClockService.now()`).
  - **Failure mode:** fail-open if Redis is unreachable so PostgreSQL remains authoritative.
- Exhausted/abusive clients are shed at the edge in **~4.4 ms p50** (`14.3k RPS/node`) before touching PostgreSQL or BullMQ.

### C. Peak Traffic Absorption via BullMQ
- Synchronous `POST /api/bookings` remains for brief/test compatibility with strict `FOR UPDATE OF tc` row locking.
- Peak-surge callers can submit to `POST /api/bookings/async` (`202 Accepted`), which validates payload + partner rate limit + sold-out Redis cache, enqueues onto `booking-processing` (`jobId = bkg-${partner}-${idempotencyKey}`), and returns immediately.
- Stateless worker replicas drain `booking-processing` (`concurrency: 20` per replica) using the exact same PostgreSQL transaction (`ORDER BY tc.id FOR UPDATE OF tc`) and push results back via Socket.IO.

### D. Multi-Replica Local Topology (`docker-compose.yml`)
```
Browser (5173) / Clients
       │
  [web: nginx] ── /api/, /trpc/, /socket.io/ ──► [lb: nginx (ip_hash, 5050)]
                                                   ├── server-1:5050 ┐
                                                   ├── server-2:5050 ├──► [redis:7 (--maxclients 10000)]
                                                   └── server-3:5050 ┘         ▲  (Pub/Sub + Token Bucket + BullMQ)
                                                          │                    │
                                                   [pgbouncer (tx pool)] ◄─────┼── worker-1 (booking/alert/rescue)
                                                          │                    └── worker-2 (booking/alert/rescue)
                                                   [postgres:16 (max_conn=200)]
```

---

## 3. Target Production Topology for 1M Simultaneous Users / 1M Edge RPS

Using the measured single-host ratios conservatively (adding 2–3× headroom for TLS, network hops, and GC pauses):

| Tier | Target Load | Single-Unit Measured | Production Sizing (Horizontal) |
|---|---|---|---|
| **CDN / Edge WAF** (Cloudflare / Envoy / AWS ALB) | **1M RPS** (reads + rate-limit shed) | `14.3k RPS` (Bun + Redis Lua) | **~80–120 edge/API replicas** across 3 AZs, or edge rate-limiting at CDN WAF (absorbs `429` before VPC). |
| **WebSocket Gateway** (Socket.IO stateless pods) | **1M concurrent sockets** | ~10k–25k sockets/pod (tuned `ulimit -n`, kernel TCP buffers) | **40–100 Socket.IO pods** behind L4/L7 sticky LB (`ip_hash` / cookie affinity) using `@socket.io/redis-streams-adapter` or sharded Pub/Sub. |
| **Redis Cluster** (Token Bucket + Cache + BullMQ) | **1M ops/s** combined | ~100k+ simple Lua ops/s per primary | **6–12 primary shards (+ replicas)** separating (a) rate-limit/cache cluster from (b) BullMQ queue cluster (AOF `everysec`). |
| **BullMQ Booking Workers** | Burst ingestion draining into PG | `~3k enqueue RPS` / node; PG lock serializes per compartment | **Autoscaled worker fleet (KEDA)** driven by queue depth; shard hot compartments only via explicit slot partitioning (never cache grants). |
| **PostgreSQL + PgBouncer** | Authoritative writes + read snapshots | `~500` concurrent burst on 1 compartment in `318 ms` p95 | **PgBouncer transaction poolers** (one per AZ) + **1 write primary** partitioned by region/lane (`lane_id` hash or hub group) + **read replicas** serving `/api/console/snapshot` & `/api/trucks`. |

### Key Bottleneck Rule (Hot-Lane Contention)
Horizontal API/worker scaling moves **100% of stateless work, WebSocket fan-out, Token Bucket enforcement, and sold-out cache rejections** out of PostgreSQL. The single intentional serialization point left is the row lock `SELECT ... FOR UPDATE OF tc` on compartments of the **same** `(lane, zone)`. Because real-world fleets span hundreds of independent lanes and trips, writes scale linearly with lane count; if a single lane becomes a flash-sale hotspot, BullMQ absorbs the spike cleanly while returning `202` and draining strictly in lock order with zero overselling and zero `5xx` errors.

---

## 4. Re-running the Benchmark

```bash
# Start isolated test PostgreSQL (5433) + Redis (6380)
bun run qa:infra:up

# Run real single-host benchmark (writes packages/qa/reports/load-bench.json)
bun run qa:load

# Run multi-replica Docker Compose stack locally
docker compose up --build
```
