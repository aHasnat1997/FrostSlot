-- FrostSlot database schema (PostgreSQL 16)
-- Run order: this file, then frostslot-seed.sql.
-- Companion to DATABASE.md.

-- ---------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------
CREATE TYPE zone            AS ENUM ('CHILLED', 'FROZEN');
CREATE TYPE health          AS ENUM ('HEALTHY', 'FAILED');
CREATE TYPE trip_status     AS ENUM ('SCHEDULED', 'EN_ROUTE', 'COMPLETED', 'CANCELLED');
CREATE TYPE shipment_status AS ENUM ('BOOKED', 'AT_RISK', 'RESCUE_APPROVED', 'RESCUED', 'STRANDED');
CREATE TYPE alloc_status    AS ENUM ('ACTIVE', 'MOVED', 'RELEASED');
CREATE TYPE incident_status AS ENUM ('OPEN', 'AWAITING_APPROVAL', 'APPROVED', 'COMPLETED', 'NO_CAPACITY');
CREATE TYPE plan_status     AS ENUM ('PROPOSED', 'APPROVED', 'SUPERSEDED', 'STALE');

-- ---------------------------------------------------------------
-- Reference data
-- ---------------------------------------------------------------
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
  code text NOT NULL UNIQUE
);

-- ---------------------------------------------------------------
-- Trips and capacity
-- ---------------------------------------------------------------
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
CREATE INDEX ix_trip_bookable ON trip (lane_id, departs_at) WHERE status = 'SCHEDULED';

-- The hot table: one row per trip and zone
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
  CHECK (reserved BETWEEN 0 AND capacity),
  FOREIGN KEY (trip_id, lane_id) REFERENCES trip (id, lane_id)
) WITH (fillfactor = 80);

-- ---------------------------------------------------------------
-- Bookings
-- ---------------------------------------------------------------
CREATE SEQUENCE shipment_code_seq START 2000;

CREATE TABLE shipment (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code         text NOT NULL UNIQUE DEFAULT 'SHP-' || nextval('shipment_code_seq'),
  partner_id   int      NOT NULL REFERENCES partner(id),
  external_ref text,
  lane_id      smallint NOT NULL REFERENCES lane(id),
  zone         zone     NOT NULL,
  pallets      smallint NOT NULL CHECK (pallets > 0),
  deliver_by   timestamptz NOT NULL,
  status       shipment_status NOT NULL DEFAULT 'BOOKED',
  booked_at    timestamptz NOT NULL,
  version      int NOT NULL DEFAULT 0,
  UNIQUE (id, zone, lane_id),
  UNIQUE (partner_id, external_ref)
);
CREATE INDEX ix_shipment_partner ON shipment (partner_id, booked_at DESC);
CREATE INDEX ix_shipment_risk    ON shipment (status, deliver_by)
  WHERE status IN ('AT_RISK', 'STRANDED');

-- Composite foreign keys make a wrong-zone or wrong-lane allocation impossible.
CREATE TABLE allocation (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id          bigint   NOT NULL,
  trip_compartment_id  bigint   NOT NULL,
  zone                 zone     NOT NULL,
  lane_id              smallint NOT NULL,
  pallets              smallint NOT NULL CHECK (pallets > 0),
  status               alloc_status NOT NULL DEFAULT 'ACTIVE',
  created_by_plan_id   bigint,
  moved_from_id        bigint REFERENCES allocation(id),
  created_at           timestamptz NOT NULL,
  closed_at            timestamptz,
  FOREIGN KEY (shipment_id, zone, lane_id)
    REFERENCES shipment (id, zone, lane_id),
  FOREIGN KEY (trip_compartment_id, zone, lane_id)
    REFERENCES trip_compartment (id, zone, lane_id),
  CHECK ((status = 'ACTIVE') = (closed_at IS NULL))
);
CREATE INDEX ix_alloc_shipment ON allocation (shipment_id);
CREATE INDEX ix_alloc_active   ON allocation (trip_compartment_id) WHERE status = 'ACTIVE';

CREATE TABLE idempotency_key (
  partner_id      int  NOT NULL REFERENCES partner(id),
  key             text NOT NULL,
  request_hash    text NOT NULL,
  response_status smallint,
  response_body   jsonb,
  shipment_id     bigint REFERENCES shipment(id),
  created_at      timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  lease_expires_at timestamptz,
  PRIMARY KEY (partner_id, key)
);
CREATE INDEX ix_idem_expiry ON idempotency_key (expires_at);

-- ---------------------------------------------------------------
-- Incidents and rescue
-- ---------------------------------------------------------------
CREATE TABLE incident (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trip_compartment_id  bigint NOT NULL REFERENCES trip_compartment(id),
  kind                 text   NOT NULL CHECK (kind IN ('COOLING_FAILURE', 'DELAY')),
  status               incident_status NOT NULL DEFAULT 'OPEN',
  version              int NOT NULL DEFAULT 0,
  audit_seq            int NOT NULL DEFAULT 0,
  spoilage_deadline    timestamptz NOT NULL,
  opened_at            timestamptz NOT NULL,
  resolved_at          timestamptz
);
-- One open incident per compartment
CREATE UNIQUE INDEX uq_incident_open
  ON incident (trip_compartment_id) WHERE status <> 'COMPLETED';

CREATE TABLE alert (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id             text   NOT NULL UNIQUE,
  trip_compartment_id  bigint NOT NULL REFERENCES trip_compartment(id),
  incident_id          bigint REFERENCES incident(id),
  type                 text   NOT NULL CHECK (type IN ('COOLING_FAILURE', 'DELAY')),
  delay_minutes        int,
  hold_minutes         int    CHECK (hold_minutes IS NULL OR hold_minutes > 0),
  occurred_at          timestamptz NOT NULL,
  received_at          timestamptz NOT NULL,
  payload              jsonb NOT NULL
);
CREATE INDEX ix_alert_incident ON alert (incident_id);

CREATE TABLE rescue_plan (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id      bigint NOT NULL REFERENCES incident(id),
  generation       int      NOT NULL DEFAULT 1,
  rank             smallint NOT NULL CHECK (rank BETWEEN 1 AND 3),
  strategy         text     NOT NULL,
  advisor          text     NOT NULL DEFAULT 'RULES',
  pallets_total    smallint NOT NULL,
  pallets_placed   smallint NOT NULL,
  pallets_stranded smallint GENERATED ALWAYS AS (pallets_total - pallets_placed) STORED,
  full_rescue      boolean  GENERATED ALWAYS AS (pallets_total = pallets_placed) STORED,
  done_by          timestamptz NOT NULL,
  spare_slots      smallint NOT NULL,
  score            numeric(8,4),
  explanation      text NOT NULL,
  status           plan_status NOT NULL DEFAULT 'PROPOSED',
  created_at       timestamptz NOT NULL,
  advisor_model    text,
  UNIQUE (incident_id, generation, rank) DEFERRABLE INITIALLY DEFERRED,
  CHECK (pallets_placed BETWEEN 0 AND pallets_total)
);
-- Exactly one approved plan per incident
CREATE UNIQUE INDEX uq_plan_approved ON rescue_plan (incident_id) WHERE status = 'APPROVED';
CREATE INDEX ix_plan_incident ON rescue_plan (incident_id, status);

ALTER TABLE allocation
  ADD CONSTRAINT fk_alloc_plan FOREIGN KEY (created_by_plan_id) REFERENCES rescue_plan(id);

CREATE TABLE rescue_plan_move (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  plan_id                bigint NOT NULL REFERENCES rescue_plan(id) ON DELETE CASCADE,
  from_allocation_id     bigint NOT NULL REFERENCES allocation(id),
  to_trip_compartment_id bigint NOT NULL REFERENCES trip_compartment(id),
  pallets                smallint NOT NULL CHECK (pallets > 0),
  UNIQUE (plan_id, from_allocation_id, to_trip_compartment_id)
);

-- ---------------------------------------------------------------
-- Audit (append-only, partitioned by month)
-- ---------------------------------------------------------------
CREATE TABLE audit_event (
  id           bigint GENERATED ALWAYS AS IDENTITY,
  occurred_at  timestamptz NOT NULL,
  incident_id  bigint REFERENCES incident(id),
  shipment_id  bigint REFERENCES shipment(id),
  seq          int,
  actor        text NOT NULL,
  action       text NOT NULL,
  outcome      text NOT NULL,
  request_id   text,
  details      jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE audit_event_2026_12 PARTITION OF audit_event
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
CREATE TABLE audit_event_2027_01 PARTITION OF audit_event
  FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
CREATE TABLE audit_event_default PARTITION OF audit_event DEFAULT;

CREATE INDEX ix_audit_incident ON audit_event (incident_id, occurred_at);
CREATE INDEX ix_audit_shipment ON audit_event (shipment_id, occurred_at);

CREATE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_event is append-only';
END $$;

CREATE TRIGGER trg_audit_immutable
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();

-- ---------------------------------------------------------------
-- Transactional outbox and durable job failures
-- ---------------------------------------------------------------
CREATE TABLE outbox (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic        text  NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL,
  published_at timestamptz,
  status       text  NOT NULL DEFAULT 'PENDING',
  claimed_by   text,
  claimed_at   timestamptz
);
CREATE INDEX ix_outbox_pending ON outbox (id) WHERE published_at IS NULL;
CREATE INDEX ix_outbox_status ON outbox (status, id) WHERE status <> 'PUBLISHED';

CREATE FUNCTION reset_demo_before_hub_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE TABLE
    audit_event,
    outbox,
    job_failure,
    rescue_plan_move,
    rescue_plan,
    alert,
    incident,
    idempotency_key,
    allocation,
    shipment,
    trip_compartment,
    trip,
    truck,
    partner,
    lane
  RESTART IDENTITY;
  PERFORM setval('shipment_code_seq', 2000, false);
  RETURN NULL;
END $$;

CREATE TRIGGER trg_reset_demo_before_hub_delete
  BEFORE DELETE ON hub
  FOR EACH STATEMENT EXECUTE FUNCTION reset_demo_before_hub_delete();

CREATE FUNCTION reset_hub_seq_after_hub_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM hub) THEN
    ALTER SEQUENCE hub_id_seq RESTART WITH 1;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER trg_reset_hub_seq_after_hub_delete
  AFTER DELETE ON hub
  FOR EACH STATEMENT EXECUTE FUNCTION reset_hub_seq_after_hub_delete();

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
