-- Add outbox compare-and-swap claiming columns for lock-free Prisma OutboxRelay (C7)
ALTER TABLE outbox
  ADD COLUMN status text NOT NULL DEFAULT 'PENDING',
  ADD COLUMN claimed_by text,
  ADD COLUMN claimed_at timestamptz;

CREATE INDEX ix_outbox_status ON outbox (status, id) WHERE status <> 'PUBLISHED';

-- Statement-level reset triggers on hub so DEMO_MODE reset uses prisma.hub.deleteMany()
-- without weakening row-level trg_audit_immutable (TC-AUD-02 stays enforced).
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
