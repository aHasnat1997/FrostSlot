/**
 * Database-level fault injection triggers for proving atomic rollback in
 * split-allocation (`TC-BKG-05`) and rescue-audit (`TC-DSP-01`) tests.
 * Installed only in test setup and removed in `afterEach`.
 */

import type { Pool } from "pg";

/**
 * Installs a PostgreSQL `BEFORE INSERT` trigger on `allocation` that raises
 * `QA_INJECTED_ALLOCATION_FAULT` (`ERRCODE 'P0001'`) on the Nth insert.
 * Uses a sequence so the counter survives across pooled connections (API + test).
 *
 * @param pool - Active PostgreSQL pool.
 * @param failOnInsertNumber - 1-based insert index that triggers the fault (e.g., `2`).
 */
export async function installAllocationFaultTrigger(
  pool: Pool,
  failOnInsertNumber: number,
): Promise<void> {
  if (!Number.isInteger(failOnInsertNumber) || failOnInsertNumber < 1) {
    throw new Error("failOnInsertNumber must be a positive integer");
  }

  await removeAllocationFaultTrigger(pool);

  await pool.query(`
    CREATE SEQUENCE qa_alloc_fault_seq START 1;
    CREATE FUNCTION qa_fail_nth_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      current_count bigint;
    BEGIN
      current_count := nextval('qa_alloc_fault_seq');
      IF current_count = ${failOnInsertNumber} THEN
        RAISE EXCEPTION 'QA_INJECTED_ALLOCATION_FAULT on insert #%', current_count
          USING ERRCODE = 'P0001';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER trg_qa_fail_nth_allocation
      BEFORE INSERT ON allocation
      FOR EACH ROW EXECUTE FUNCTION qa_fail_nth_allocation();
  `);
}

/**
 * Removes the allocation fault injection trigger, function, and sequence.
 *
 * @param pool - Active PostgreSQL pool.
 */
export async function removeAllocationFaultTrigger(pool: Pool): Promise<void> {
  await pool.query(`
    DROP TRIGGER IF EXISTS trg_qa_fail_nth_allocation ON allocation;
    DROP FUNCTION IF EXISTS qa_fail_nth_allocation();
    DROP SEQUENCE IF EXISTS qa_alloc_fault_seq;
  `);
}

/**
 * Installs a PostgreSQL `BEFORE INSERT` trigger on `audit_event` that raises
 * `QA_INJECTED_AUDIT_FAULT` (`ERRCODE 'P0001'`) to prove rescue approvals roll back
 * atomically when audit insertion fails (`TC-DSP-01`).
 *
 * @param pool - Active PostgreSQL pool.
 */
export async function installAuditFaultTrigger(pool: Pool): Promise<void> {
  await removeAuditFaultTrigger(pool);

  await pool.query(`
    CREATE FUNCTION qa_fail_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'QA_INJECTED_AUDIT_FAULT'
        USING ERRCODE = 'P0001';
    END $$;
    CREATE TRIGGER trg_qa_fail_audit_insert
      BEFORE INSERT ON audit_event
      FOR EACH ROW EXECUTE FUNCTION qa_fail_audit_insert();
  `);
}

/**
 * Removes the audit fault injection trigger and function.
 *
 * @param pool - Active PostgreSQL pool.
 */
export async function removeAuditFaultTrigger(pool: Pool): Promise<void> {
  await pool.query(`
    DROP TRIGGER IF EXISTS trg_qa_fail_audit_insert ON audit_event;
    DROP FUNCTION IF EXISTS qa_fail_audit_insert();
  `);
}

/**
 * Installs a PostgreSQL `BEFORE INSERT` trigger on `outbox` that raises
 * `QA_INJECTED_OUTBOX_FAULT` (`ERRCODE 'P0001'`) to prove alert ingestion rolls
 * back `alert` and `outbox` atomically without publishing to BullMQ (`TC-ALT-09`).
 *
 * @param pool - Active PostgreSQL pool.
 */
export async function installOutboxFaultTrigger(pool: Pool): Promise<void> {
  await removeOutboxFaultTrigger(pool);

  await pool.query(`
    CREATE FUNCTION qa_fail_outbox_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'QA_INJECTED_OUTBOX_FAULT'
        USING ERRCODE = 'P0001';
    END $$;
    CREATE TRIGGER trg_qa_fail_outbox_insert
      BEFORE INSERT ON outbox
      FOR EACH ROW EXECUTE FUNCTION qa_fail_outbox_insert();
  `);
}

/**
 * Removes the outbox fault injection trigger and function.
 *
 * @param pool - Active PostgreSQL pool.
 */
export async function removeOutboxFaultTrigger(pool: Pool): Promise<void> {
  await pool.query(`
    DROP TRIGGER IF EXISTS trg_qa_fail_outbox_insert ON outbox;
    DROP FUNCTION IF EXISTS qa_fail_outbox_insert();
  `);
}
