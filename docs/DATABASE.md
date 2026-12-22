# FrostSlot: Database Design

Version 1.0 · PostgreSQL 16 · Companion to `SRS.md` and `TEST-PLAN.md`

## 1. Design principles

1. **PostgreSQL is the only source of truth.** Redis can be wiped at any moment without breaking a guarantee.
2. **Constraints carry the guarantees.** Application code is the first line of defense; CHECK, unique and foreign keys are the last. A bug in the code must not be able to oversell.
3. **Trip is not truck.** A truck is a long-lived asset. A trip is one run on one lane. Capacity belongs to a trip, never to a truck, so the schema works after day one.
4. **Lane is the shard key.** Every booking transaction, and every rescue (rescue only targets trucks on the same lane), touches rows of one lane. `lane_id` is therefore copied onto every capacity-related table, so tables can be split by lane without rewriting transactions.
5. **Append, don't overwrite.** Cargo moves create new allocation rows and close old ones. History is never edited. Audit rows are immutable.
6. **Counters are denormalized on purpose.** `trip_compartment.reserved` is the hot counter, kept equal to the sum of active allocations in the same transaction, and checked by a reconciliation query.
7. **Time comes from the application.** Pass the demo clock into every write, so tests never depend on today's date.

## 2. Entity relationship diagram

```mermaid
erDiagram
  HUB ||--o{ LANE : "origin"
  HUB ||--o{ LANE : "destination"
  LANE ||--o{ TRIP : "served by"
  TRUCK ||--o{ TRIP : "runs"
  TRIP ||--|{ TRIP_COMPARTMENT : "has"
  PARTNER ||--o{ SHIPMENT : "books"
  PARTNER ||--o{ IDEMPOTENCY_KEY : "owns"
  IDEMPOTENCY_KEY o|--o| SHIPMENT : "result"
  SHIPMENT ||--|{ ALLOCATION : "placed as"
  TRIP_COMPARTMENT ||--o{ ALLOCATION : "holds"
  TRIP_COMPARTMENT ||--o{ ALERT : "raises"
  TRIP_COMPARTMENT ||--o{ INCIDENT : "suffers"
  INCIDENT ||--o{ ALERT : "groups"
  INCIDENT ||--o{ RESCUE_PLAN : "proposes"
  RESCUE_PLAN ||--|{ RESCUE_PLAN_MOVE : "contains"
  ALLOCATION ||--o{ RESCUE_PLAN_MOVE : "moved by"
  TRIP_COMPARTMENT ||--o{ RESCUE_PLAN_MOVE : "target of"
  RESCUE_PLAN ||--o{ ALLOCATION : "creates"
  INCIDENT ||--o{ AUDIT_EVENT : "logged in"
  SHIPMENT ||--o{ AUDIT_EVENT : "logged in"

  HUB { smallint id PK
        text code UK }
  LANE { smallint id PK
         smallint origin_hub_id FK
         smallint destination_hub_id FK
         int distance_km }
  PARTNER { int id PK
            text code UK
            int rate_limit_per_sec }
  TRUCK { int id PK
          text code UK }
  TRIP { bigint id PK
         int truck_id FK
         smallint lane_id FK
         timestamptz departs_at
         timestamptz eta
         int delay_minutes
         enum status }
  TRIP_COMPARTMENT { bigint id PK
                     bigint trip_id FK
                     smallint lane_id FK
                     enum zone
                     smallint capacity
                     smallint reserved
                     enum health
                     int version }
  SHIPMENT { bigint id PK
             text code UK
             int partner_id FK
             text external_ref
             smallint lane_id FK
             enum zone
             smallint pallets
             timestamptz deliver_by
             enum status
             int version }
  ALLOCATION { bigint id PK
               bigint shipment_id FK
               bigint trip_compartment_id FK
               enum zone
               smallint lane_id
               smallint pallets
               enum status
               bigint created_by_plan_id FK
               bigint moved_from_id FK }
  IDEMPOTENCY_KEY { int partner_id PK
                    text key PK
                    text request_hash
                    smallint response_status
                    jsonb response_body
                    bigint shipment_id FK
                    timestamptz expires_at }
  ALERT { bigint id PK
          text event_id UK
          bigint trip_compartment_id FK
          bigint incident_id FK
          text type
          int hold_minutes
          timestamptz occurred_at }
  INCIDENT { bigint id PK
             bigint trip_compartment_id FK
             enum status
             int version
             int audit_seq
             timestamptz spoilage_deadline }
  RESCUE_PLAN { bigint id PK
                bigint incident_id FK
                int generation
                smallint rank
                text strategy
                smallint pallets_total
                smallint pallets_placed
                timestamptz done_by
                enum status }
  RESCUE_PLAN_MOVE { bigint id PK
                     bigint plan_id FK
                     bigint from_allocation_id FK
                     bigint to_trip_compartment_id FK
                     smallint pallets }
  AUDIT_EVENT { bigint id PK
                timestamptz occurred_at PK
                bigint incident_id FK
                bigint shipment_id FK
                text actor
                text action
                text outcome }
  OUTBOX { bigint id PK
           text topic
           jsonb payload
           timestamptz published_at }
```

`OUTBOX` has no relationships on purpose. It is a delivery buffer, not part of the domain.

## 3. Table roles

| Table | Role | Write rate | Grows |
|---|---|---|---|
| hub, lane, partner, truck | Reference data | Rare | No |
| trip | One run of a truck on a lane | Low | Daily |
| trip_compartment | **Hot counter**: capacity, reserved, health per trip and zone | High | With trips |
| shipment | One booking | High | Forever |
| allocation | Pallets of a shipment in a compartment, with history | High | Forever |
| idempotency_key | Stored result of each booking request | High | Expires |
| alert | Raw failure and delay alerts | Burst | Slow |
| incident | One disruption per compartment | Low | Slow |
| rescue_plan, rescue_plan_move | Proposed and approved moves | Low | Slow |
| audit_event | Immutable decision log | Medium | Forever |
| outbox | Events waiting for the queue | Medium | Deleted |

## 4. Schema (PostgreSQL DDL)

Prisma cannot express partial unique indexes, CHECK constraints, generated columns, triggers or partitions. Put this SQL in the first migration (`prisma migrate dev --create-only`) and map the same tables in `schema.prisma`.

```sql
-- Enums
CREATE TYPE zone            AS ENUM ('CHILLED', 'FROZEN');
CREATE TYPE health          AS ENUM ('HEALTHY', 'FAILED');
CREATE TYPE trip_status     AS ENUM ('SCHEDULED', 'EN_ROUTE', 'COMPLETED', 'CANCELLED');
CREATE TYPE shipment_status AS ENUM ('BOOKED', 'AT_RISK', 'RESCUE_APPROVED', 'RESCUED', 'STRANDED');
CREATE TYPE alloc_status    AS ENUM ('ACTIVE', 'MOVED', 'RELEASED');
CREATE TYPE incident_status AS ENUM ('OPEN', 'AWAITING_APPROVAL', 'APPROVED', 'COMPLETED', 'NO_CAPACITY');
CREATE TYPE plan_status     AS ENUM ('PROPOSED', 'APPROVED', 'SUPERSEDED', 'STALE');

-- Reference data
CREATE TABLE hub (
  id   smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  lat  numeric(9,6) NOT NULL,
  lng  numeric(9,6) NOT NULL
);

CREATE TABLE lane (
  id                 smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  origin_hub_id      smallint NOT NULL REFERENCES hub(id),
  destination_hub_id smallint NOT NULL REFERENCES hub(id),
  distance_km        int NOT NULL CHECK (distance_km > 0),
  UNIQUE (origin_hub_id, destination_hub_id),
  CHECK (origin_hub_id <> destination_hub_id)
);

CREATE TABLE partner (
  id                 int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code               text NOT NULL UNIQUE,
  name               text NOT NULL,
  rate_limit_per_sec int NOT NULL DEFAULT 50 CHECK (rate_limit_per_sec > 0)
);

CREATE TABLE truck (
  id   int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE                 -- 'TRK-01'
);

-- A run of a truck on a lane
CREATE TABLE trip (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  truck_id      int      NOT NULL REFERENCES truck(id),
  lane_id       smallint NOT NULL REFERENCES lane(id),
  departs_at    timestamptz NOT NULL,
  eta           timestamptz NOT NULL,
  delay_minutes int NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0),
  status        trip_status NOT NULL DEFAULT 'SCHEDULED',
  UNIQUE (truck_id, departs_at),
  UNIQUE (id, lane_id),
  CHECK (eta > departs_at)
);

-- THE HOT TABLE: one row per trip and zone
CREATE TABLE trip_compartment (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trip_id   bigint   NOT NULL,
  lane_id   smallint NOT NULL,
  zone      zone     NOT NULL,
  capacity  smallint NOT NULL CHECK (capacity > 0),
  reserved  smallint NOT NULL DEFAULT 0,
  health    health   NOT NULL DEFAULT 'HEALTHY',
  version   int      NOT NULL DEFAULT 0,
  UNIQUE (trip_id, zone),
  UNIQUE (id, zone, lane_id),
  CHECK (reserved BETWEEN 0 AND capacity),            -- the oversell guard
  FOREIGN KEY (trip_id, lane_id) REFERENCES trip (id, lane_id)
);

-- Bookings
CREATE SEQUENCE shipment_code_seq START 1000;

CREATE TABLE shipment (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code              text NOT NULL UNIQUE DEFAULT 'SHP-' || nextval('shipment_code_seq'),
  partner_id        int      NOT NULL REFERENCES partner(id),
  external_ref      text,
  lane_id           smallint NOT NULL REFERENCES lane(id),
  zone              zone     NOT NULL,
  pallets           smallint NOT NULL CHECK (pallets > 0),
  deliver_by        timestamptz NOT NULL,
  status            shipment_status NOT NULL DEFAULT 'BOOKED',
  booked_at         timestamptz NOT NULL,
  version           int NOT NULL DEFAULT 0,
  UNIQUE (id, zone, lane_id),
  UNIQUE (partner_id, external_ref)
);

-- Cargo placement. Composite foreign keys make a wrong-zone or wrong-lane
-- allocation impossible, whatever the application does.
CREATE TABLE allocation (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id          bigint   NOT NULL,
  trip_compartment_id  bigint   NOT NULL,
  zone                 zone     NOT NULL,
  lane_id              smallint NOT NULL,
  pallets              smallint NOT NULL CHECK (pallets > 0),
  status               alloc_status NOT NULL DEFAULT 'ACTIVE',
  created_by_plan_id   bigint,                         -- set when created by a rescue
  moved_from_id        bigint REFERENCES allocation(id),
  created_at           timestamptz NOT NULL,
  closed_at            timestamptz,
  FOREIGN KEY (shipment_id, zone, lane_id)
    REFERENCES shipment (id, zone, lane_id),
  FOREIGN KEY (trip_compartment_id, zone, lane_id)
    REFERENCES trip_compartment (id, zone, lane_id),
  CHECK ((status = 'ACTIVE') = (closed_at IS NULL))
);

-- Idempotency: the primary key is the lock
CREATE TABLE idempotency_key (
  partner_id      int  NOT NULL REFERENCES partner(id),
  key             text NOT NULL,
  request_hash    text NOT NULL,
  response_status smallint,
  response_body   jsonb,
  shipment_id     bigint REFERENCES shipment(id),
  created_at      timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (partner_id, key)
);
CREATE INDEX ix_idem_expiry ON idempotency_key (expires_at);

-- Incidents and rescue
CREATE TABLE incident (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trip_compartment_id  bigint NOT NULL REFERENCES trip_compartment(id),
  kind                 text   NOT NULL CHECK (kind IN ('COOLING_FAILURE', 'DELAY')),
  status               incident_status NOT NULL DEFAULT 'OPEN',
  version              int NOT NULL DEFAULT 0,          -- optimistic decision guard
  audit_seq            int NOT NULL DEFAULT 0,          -- per-incident audit counter
  spoilage_deadline    timestamptz NOT NULL,            -- occurred_at + holdMinutes
  opened_at            timestamptz NOT NULL,
  resolved_at          timestamptz
);
-- One open incident per compartment
CREATE UNIQUE INDEX uq_incident_open
  ON incident (trip_compartment_id) WHERE status <> 'COMPLETED';

CREATE TABLE alert (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id             text   NOT NULL UNIQUE,          -- sensor's id: dedupe key
  trip_compartment_id  bigint NOT NULL REFERENCES trip_compartment(id),
  incident_id          bigint REFERENCES incident(id),
  type                 text   NOT NULL CHECK (type IN ('COOLING_FAILURE', 'DELAY')),
  delay_minutes        int,
  hold_minutes         int    CHECK (hold_minutes IS NULL OR hold_minutes > 0),
  occurred_at          timestamptz NOT NULL,
  received_at          timestamptz NOT NULL,
  payload              jsonb NOT NULL
);

CREATE TABLE rescue_plan (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id     bigint NOT NULL REFERENCES incident(id),
  generation      int      NOT NULL DEFAULT 1,          -- replan counter
  rank            smallint NOT NULL CHECK (rank BETWEEN 1 AND 3),
  strategy        text     NOT NULL,                    -- FASTEST, BALANCED, PARTIAL
  advisor         text     NOT NULL DEFAULT 'RULES',    -- RULES or LLM
  advisor_model   text,                                 -- e.g. 'gemini/gemini-3.8-flash' or 'ollama/qwen2.5:1.5b'
  pallets_total   smallint NOT NULL,
  pallets_placed  smallint NOT NULL,
  pallets_stranded smallint GENERATED ALWAYS AS (pallets_total - pallets_placed) STORED,
  full_rescue     boolean  GENERATED ALWAYS AS (pallets_total = pallets_placed) STORED,
  done_by         timestamptz NOT NULL,
  spare_slots     smallint NOT NULL,
  score           numeric(8,4),
  explanation     text NOT NULL,
  status          plan_status NOT NULL DEFAULT 'PROPOSED',
  created_at      timestamptz NOT NULL,
  UNIQUE (incident_id, generation, rank),
  CHECK (pallets_placed BETWEEN 0 AND pallets_total)
);
-- Exactly one approved plan per incident
CREATE UNIQUE INDEX uq_plan_approved ON rescue_plan (incident_id) WHERE status = 'APPROVED';

ALTER TABLE allocation
  ADD FOREIGN KEY (created_by_plan_id) REFERENCES rescue_plan(id);

CREATE TABLE rescue_plan_move (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  plan_id                bigint NOT NULL REFERENCES rescue_plan(id) ON DELETE CASCADE,
  from_allocation_id     bigint NOT NULL REFERENCES allocation(id),
  to_trip_compartment_id bigint NOT NULL REFERENCES trip_compartment(id),
  pallets                smallint NOT NULL CHECK (pallets > 0),
  UNIQUE (plan_id, from_allocation_id, to_trip_compartment_id)
);

-- Audit: append-only, partitioned by month
CREATE TABLE audit_event (
  id           bigint GENERATED ALWAYS AS IDENTITY,
  occurred_at  timestamptz NOT NULL,
  incident_id  bigint REFERENCES incident(id),
  shipment_id  bigint REFERENCES shipment(id),
  seq          int,                                     -- from incident.audit_seq
  actor        text NOT NULL,
  action       text NOT NULL,
  outcome      text NOT NULL,
  request_id   text,
  details      jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE audit_event_2026_12 PARTITION OF audit_event
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
CREATE INDEX ix_audit_incident ON audit_event (incident_id, occurred_at);
CREATE INDEX ix_audit_shipment ON audit_event (shipment_id, occurred_at);

CREATE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_event is append-only'; END $$;
CREATE TRIGGER trg_audit_immutable
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();

-- Transactional outbox
CREATE TABLE outbox (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic        text  NOT NULL,                          -- 'alert-processing' | 'rescue-planning'
  status       text  NOT NULL DEFAULT 'PENDING',        -- 'PENDING' | 'PUBLISHING' | 'PUBLISHED'
  claimed_by   text,
  claimed_at   timestamptz,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL,
  published_at timestamptz
);
CREATE INDEX ix_outbox_pending ON outbox (id) WHERE published_at IS NULL;

-- Optional: durable copy of failed queue jobs (Redis may be wiped)
CREATE TABLE job_failure (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue      text NOT NULL,
  job_id     text NOT NULL,
  payload    jsonb NOT NULL,
  error      text NOT NULL,
  attempts   smallint NOT NULL,
  failed_at  timestamptz NOT NULL,
  retried_at timestamptz
);
```

## 5. Indexes and the query each one serves

| Index | Serves |
|---|---|
| `trip (lane_id, departs_at) WHERE status = 'SCHEDULED'` | Booking: find bookable trips on a lane |
| `trip_compartment UNIQUE (trip_id, zone)` | Join from trip to its compartment |
| `allocation (trip_compartment_id) WHERE status = 'ACTIVE'` | Reconciliation, rescue: what is on this compartment |
| `allocation (shipment_id)` | Shipment detail and timeline |
| `shipment (partner_id, external_ref)` | Duplicate external reference guard (`409`) |
| `shipment (partner_id, booked_at DESC)` | Partner history |
| `shipment (status, deliver_by) WHERE status IN ('AT_RISK','STRANDED')` | Console incident list |
| `uq_incident_open` | Alert handler: find or create the open incident |
| `rescue_plan (incident_id, status)` | Console plan cards |
| `ix_outbox_pending` | Relay: next unpublished events |
| `ix_idem_expiry` | Cleanup job |
| `ix_audit_incident`, `ix_audit_shipment` | Timeline panels |

Add `shipment (status, deliver_by)` and the allocation partial index in the first migration. Add the others when a test or `EXPLAIN` shows the need, since every extra index slows the hot writes.

## 6. Critical transactions

> **Runtime note:** While the conceptual SQL transactions below illustrate the locking invariants, all runtime data access in `apps/server/src` uses **Prisma 7** (`@prisma/adapter-pg`) with zero raw SQL — optimistic CAS (`updateMany` with `version` and `reserved <= capacity - n` in ascending `BigInt(id)` order), `P2002` conflict handling, and `outbox` `PUBLISHING` CAS claims. See `docs/DESIGN.md` ("Prisma concurrency & CAS patterns") for exact mappings.

Isolation level: **READ COMMITTED**. SERIALIZABLE would add retries without adding safety here.

### 6.1 Booking (all or nothing)

Before opening a transaction, reject any booking request missing the `Idempotency-Key` header with `400 Bad Request`.

```sql
BEGIN;
-- 1. Claim the idempotency key. A concurrent duplicate waits here
--    until this transaction commits or rolls back.
INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at)
VALUES ($partner, $key, $hash, $now, $now + interval '24 hours')
ON CONFLICT DO NOTHING RETURNING partner_id;
--    0 rows: read the stored row. Same hash: return its response.
--    Different hash: 422 KEY_REUSED. Nothing else runs.

-- 1b. If externalRef is supplied, check for a duplicate under another key
SELECT id FROM shipment WHERE partner_id = $partner AND external_ref = $external_ref;
--    Row exists: ROLLBACK and return 409 DUPLICATE_EXTERNAL_REF.
--    UNIQUE (partner_id, external_ref) backs this check under concurrency.

-- 2. Lock candidate compartments in ascending id order
SELECT tc.id, tc.capacity - tc.reserved AS free
FROM trip t
JOIN trip_compartment tc ON tc.trip_id = t.id
WHERE t.lane_id = $lane AND t.status = 'SCHEDULED'
  AND t.departs_at > $now AND t.eta <= $deliver_by
  AND tc.zone = $zone AND tc.health = 'HEALTHY' AND tc.reserved < tc.capacity
ORDER BY tc.id
FOR UPDATE OF tc;

-- 3. In application code: sum free slots. If < pallets, ROLLBACK and return 409.
--    The rollback also removes the idempotency row, so a retry is re-evaluated.

-- 4. Reserve, record, answer
UPDATE trip_compartment SET reserved = reserved + $n, version = version + 1 WHERE id = $id;
INSERT INTO shipment (partner_id, external_ref, lane_id, zone, pallets, deliver_by, booked_at)
VALUES ($partner, $external_ref, $lane, $zone, $pallets, $deliver_by, $now) RETURNING id;
INSERT INTO allocation (...);                         -- one row per compartment used
UPDATE idempotency_key SET response_status = 201, response_body = $json, shipment_id = $sid
WHERE partner_id = $partner AND key = $key;
COMMIT;
```

The `CHECK (reserved <= capacity)` constraint would still reject an oversell if step 2 were ever wrong.

### 6.2 Alert ingestion

```sql
BEGIN;
INSERT INTO alert (event_id, trip_compartment_id, type, delay_minutes, hold_minutes, occurred_at, received_at, payload)
VALUES ($event_id, $tc_id, $type, $delay_minutes, $hold_minutes, $occurred_at, $now, $payload)
ON CONFLICT (event_id) DO NOTHING RETURNING id;
-- 0 rows: duplicate, answer 202 and stop
INSERT INTO outbox (topic, payload, created_at) VALUES ('alert-processing', $json, $now);
COMMIT;                                                -- then 202
```

The relay publishes with `SELECT ... FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`, uses the outbox `id` as the BullMQ job ID, and marks rows published. Delivery is at least once, so the consumer must be idempotent.

### 6.3 Open incident (worker)

Failure scope is per compartment (`trip_compartment_id`). For a cooling failure, `incident.spoilage_deadline` is `occurred_at + make_interval(mins => hold_minutes)`.

```sql
INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
VALUES ($tc_id, $type, $occurred_at + make_interval(mins => $hold_minutes), $now)
ON CONFLICT (trip_compartment_id) WHERE status <> 'COMPLETED' DO NOTHING;
UPDATE trip_compartment SET health = 'FAILED' WHERE id = $tc_id;   -- blocks bookings & rescues on this compartment only
UPDATE shipment s SET status = 'AT_RISK'
  FROM allocation a WHERE a.shipment_id = s.id AND a.trip_compartment_id = $tc_id AND a.status = 'ACTIVE';
```

### 6.4 Approve a rescue plan

```sql
BEGIN;
SELECT * FROM incident WHERE id = $inc FOR UPDATE;      -- 1. incident first
-- version <> $expected, or status not AWAITING_APPROVAL: ROLLBACK,
-- then record RESCUE_CONFLICT in a second transaction and return 409 VERSION_CONFLICT.

SELECT tc.id, tc.capacity - tc.reserved AS free, tc.health, t.eta
FROM trip_compartment tc
JOIN trip t ON t.id = tc.trip_id
WHERE tc.id = ANY($source_and_targets) ORDER BY tc.id FOR UPDATE OF tc;   -- 2. then compartments
-- Revalidate each move against:
--   (a) target free slots >= pallets and target health = 'HEALTHY'
--   (b) transfer_done_by <= incident.spoilage_deadline
--   (c) per-shipment target_trip.eta <= shipment.deliver_by
-- Anything wrong: ROLLBACK, then in a second transaction mark plan STALE,
-- record RESCUE_STALE, queue a replan job, and return 409 PLAN_STALE.

-- 3. Move cargo as new rows; never edit history
UPDATE allocation SET status = 'MOVED', closed_at = $now WHERE id = ANY($from_ids);
INSERT INTO allocation (..., moved_from_id, created_by_plan_id) ...;
UPDATE trip_compartment SET reserved = reserved - $out WHERE id = $source;
UPDATE trip_compartment SET reserved = reserved + $in  WHERE id = $target;   -- per target
UPDATE shipment SET status = 'RESCUE_APPROVED' ...;
UPDATE rescue_plan SET status = 'APPROVED' WHERE id = $plan;                 -- unique index decides
UPDATE rescue_plan SET status = 'SUPERSEDED' WHERE incident_id = $inc AND id <> $plan;
UPDATE incident SET status = 'APPROVED', version = version + 1, audit_seq = audit_seq + 1
WHERE id = $inc RETURNING audit_seq;
INSERT INTO audit_event (incident_id, seq, actor, action, outcome, ...) VALUES (...);
COMMIT;
```

Two managers approving at once: both read version N, the first takes the incident row lock, commits and bumps the version, and the second sees version N+1, rolls back, logs `RESCUE_CONFLICT` in a second transaction, and gets 409. `uq_plan_approved` is the safety net if that check were ever skipped.

**Conflict audit transaction:** Rejected dispatcher decisions (`RESCUE_CONFLICT`, `RESCUE_STALE`, `OVERRIDE_BLOCKED`) cannot commit inside the rolled-back transaction, so they run in a short second transaction that locks the incident row, takes the next `audit_seq`, and appends the `audit_event` with that `seq`:

```sql
BEGIN;
UPDATE incident SET audit_seq = audit_seq + 1 WHERE id = $inc RETURNING audit_seq;
INSERT INTO audit_event (occurred_at, incident_id, seq, actor, action, outcome, request_id, details)
VALUES ($now, $inc, $seq, $actor, $conflict_action, 'REJECTED', $req_id, $details);
COMMIT;
```

**Lock order, always:** incident, then compartments by ascending ID. Booking locks only compartments in ascending ID, so booking and rescue cannot deadlock each other.

### 6.5 Pickup and override
- **Pickup:** incident `APPROVED` to `COMPLETED`, shipments `RESCUE_APPROVED` to `RESCUED`. After this, override rolls back, logs `OVERRIDE_BLOCKED` in the conflict audit transaction, and returns 409 `ALREADY_PICKED_UP`.
- **Override:** same transaction shape as approval. Close the old approved plan's allocations, release their reserved slots, apply the new plan, increment the version.
- **Partial plan:** shipments with stranded pallets become `STRANDED`, and approval requires an explicit `confirmPartial` flag (FR-DSP-05).

## 7. Invariants (run after every concurrency test)

```sql
-- 1. Reserved equals the sum of active allocations. Expect 0 rows.
SELECT tc.id, tc.reserved, COALESCE(a.pallets, 0) AS active
FROM trip_compartment tc
LEFT JOIN (SELECT trip_compartment_id, SUM(pallets) AS pallets
           FROM allocation WHERE status = 'ACTIVE' GROUP BY 1) a
  ON a.trip_compartment_id = tc.id
WHERE tc.reserved <> COALESCE(a.pallets, 0);

-- 2. Every non-stranded shipment is fully placed. Expect 0 rows.
SELECT s.id FROM shipment s
LEFT JOIN (SELECT shipment_id, SUM(pallets) AS pallets
           FROM allocation WHERE status = 'ACTIVE' GROUP BY 1) a ON a.shipment_id = s.id
WHERE s.status <> 'STRANDED' AND s.pallets <> COALESCE(a.pallets, 0);

-- 3. At most one approved plan per incident, one open incident per compartment,
--    and contiguous audit_seq per incident (no gaps or duplicates).
--    Guaranteed by unique indexes and incident.audit_seq; check after chaos tests.
```

Run query 1 as a scheduled reconciliation job in production, and alert if it ever returns rows.

## 8. Scaling plan

```mermaid
flowchart LR
  P[Partners] --> LB[Load balancer] --> API[API x N]
  API --> R[(Redis)]
  API --> PB[PgBouncer] --> PG[(PostgreSQL primary)]
  PG --> RR[(Read replica)]
  API -.reads.-> RR
  PG --> OB[Outbox relay] --> Q[BullMQ] --> W[Workers x N] --> PB
```

| Concern | Decision |
|---|---|
| **Hot rows** | One row per trip and zone. Contention only exists between bookings for the same trip and zone, and a lane has many trips, so spread is natural. Measure before optimizing. |
| **Hotter than one row** | Two escape hatches, in order: (a) split the counter into N sub-counters per compartment and lock one at random; (b) slot-level inventory, one row per pallet slot, claimed with `FOR UPDATE SKIP LOCKED`. Option (b) avoids waiting but can reject falsely while others hold rows, so keep it as a later step. |
| **Connections** | PgBouncer in transaction mode in front of Postgres. Keep one interactive transaction per booking, and cap concurrent bookings in the API (a bounded semaphore) so the pool never becomes the queue. With Prisma, set `pgbouncer=true` and test interactive transactions. |
| **Reads** | The console receives coalesced fleet snapshots over Socket.IO (`@socket.io/redis-adapter`, zero HTTP polling) and reads `/api/console/invariants` directly from PostgreSQL. Never route booking validation to a replica, because replicas lag. |
| **Sharding** | Shard by `lane_id` (or region) when one primary is not enough. No transaction spans lanes, so this needs no application redesign. This is why `lane_id` is on every capacity table. |
| **Partitioning** | `audit_event` monthly now. If alert volume grows, partition `alert` monthly too. Keep partitions in a retention policy and drop or archive old ones. |
| **Cleanup** | Delete expired `idempotency_key` rows in small batches (`WHERE expires_at < now() LIMIT 1000`). Delete published `outbox` rows older than 7 days. Archive completed trips with their shipments and allocations. |
| **Failure** | Redis down: booking continues (no rate limit or early reject), alerts queue in the outbox and replay on recovery. Worker crash: unacknowledged jobs retry, and idempotent handlers make that safe. Primary failover: clients retry with the same idempotency key. |
| **Vacuum** | `trip_compartment` takes many small updates. Set a low autovacuum scale factor and fillfactor 80 on it so updates stay HOT (heap-only tuples). |

These are design choices to verify with the load test in `TEST-PLAN.md`, not measured results.

## 9. Redis keyspace (cache only, never truth)

| Key | Value | TTL |
|---|---|---|
| `rl:{partner}:{epochSec}` | per-partner fixed-window request count (`429 RATE_LIMITED` + `Retry-After`; browser token bucket removed) | 2 s |
| `avail:{lane}:{zone}` | sold-out flag / free-slot cache (early reject only, never admits) | `AVAIL_CACHE_TTL_SEC`, deleted on any release |
| `frostslot:worker:heartbeat` | live planner worker heartbeat (read by both header and `/system`) | short TTL, refreshed by worker |
| `frostslot:realtime:events` | Redis Pub/Sub channel driving Socket.IO multi-replica broadcast | pub/sub (ephemeral) |
| BullMQ queues | `alert-processing`, `rescue-planning`, `booking-processing`, `dead-letter` | Per job |

`avail` may reject a booking early when it shows too few slots. It never admits one.

## 10. Seed data mapping (matches the Stitch screens)

| Screen data | Rows |
|---|---|
| TRK-01 to TRK-06 | 6 `truck`, 6 `trip` (departure offsets from the startup time) |
| Chilled and frozen strips | 12 `trip_compartment` rows with the capacity and reserved values from the SRS seed |
| SHP-1042 and SHP-1043 on TRK-03 | 2 shipments with allocations on TRK-03 chilled (5 + 3 = 8 reserved) |
| SHP-1037, 1031, 1029, 1024 | 4 shipments on TRK-01, TRK-04, TRK-05 and TRK-06 |
| "Partner A to E" | 5 `partner` rows |
| Hubs and lanes | Dhaka, Chattogram, Khulna, Sylhet, and 3 lanes |

The seed must also create filler allocations so every compartment's `reserved` equals its active allocations (invariant 1). The UI shows only a few shipments but the counters must still add up.

## 11. Schema tests to add to TEST-PLAN.md

| ID | Given / when | Expect |
|---|---|---|
| TC-DB-01 | Update `reserved` above `capacity` directly | Database error |
| TC-DB-02 | Insert an allocation whose zone differs from its shipment's zone | Foreign key error |
| TC-DB-03 | Insert an allocation on another lane's compartment | Foreign key error |
| TC-DB-04 | Open a second incident on the same compartment | Unique violation |
| TC-DB-05 | Mark two plans of one incident APPROVED | Unique violation |
| TC-DB-06 | Update or delete an `audit_event` row | Trigger exception |
| TC-DB-07 | Insert the same `(partner_id, key)` twice | Unique violation |
| TC-DB-08 | Run invariant queries 1 and 2 after TC-CON-01 to TC-CON-07 | 0 rows each |
| TC-DB-09 | Insert two shipments with the same `(partner_id, external_ref)` | Unique violation |
| TC-DB-10 | Run invariant 3 check (one open incident per compartment, at most one approved plan per incident, contiguous `audit_event.seq` per incident) | 0 rows each |

## 12. Decisions to defend in the interview

1. **Why counters, not locking rows per pallet?** Simple, fast, and the constraint backs it. Slot rows are the documented next step.
2. **Why not Redis locks?** A lock in Redis can expire or be lost; a row lock in Postgres cannot disagree with the data.
3. **Why insert new allocation rows on a rescue?** History stays intact and an audit can replay what happened.
4. **Why a transactional outbox?** The alert and its event commit together, so a crash cannot lose an alert or publish one that was not stored.
5. **Why trip and truck separate?** Capacity changes per run. Without this, the second day needs a redesign.
6. **Why composite foreign keys?** The database refuses a wrong-zone placement even if the code has a bug.
7. **What would break first at 100 times the traffic?** The connection pool and the hottest compartment rows, then the single primary. The mitigations are in section 8, in that order.

## 13. Open points

All prior open points (`trip` for one-run demo, one `shipment` per booking request, and compartment-scoped failure/delay incidents) are decided and reflected above.
