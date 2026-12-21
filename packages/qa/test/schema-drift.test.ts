/**
 * Schema drift verification test:
 * Creates one temporary database via `prisma migrate deploy` and another directly
 * from `docs/frostslot-schema.sql`, then compares every table, column, type,
 * nullability, generated expression, constraint, index, and trigger.
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { TEST_DATABASE_URL } from "../lib/env";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SCHEMA_SQL_PATH = path.join(REPO_ROOT, "docs", "frostslot-schema.sql");

const PRISMA_DB = "frostslot_drift_prisma";
const SQL_DB = "frostslot_drift_sql";

function withDatabase(baseUrl: string, dbName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

async function inspectSchema(connectionString: string) {
  const pool = new Pool({ connectionString, max: 2 });
  try {
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
       ORDER BY table_name`,
    );

    const columns = await pool.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      udt_name: string;
      is_nullable: string;
      is_generated: string;
    }>(
      `SELECT table_name, column_name, data_type, udt_name, is_nullable, is_generated
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
       ORDER BY table_name, ordinal_position`,
    );

    const constraints = await pool.query<{
      relname: string;
      contype: string;
      def: string;
    }>(
      `SELECT c.relname, con.contype::text AS contype, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname <> '_prisma_migrations'
       ORDER BY c.relname, con.contype, pg_get_constraintdef(con.oid)`,
    );

    const indexes = await pool.query<{
      tablename: string;
      indexname: string;
      indexdef: string;
    }>(
      `SELECT tablename, indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
       ORDER BY tablename, indexname`,
    );

    const triggers = await pool.query<{
      relname: string;
      tgname: string;
      def: string;
    }>(
      `SELECT c.relname, t.tgname, pg_get_triggerdef(t.oid) AS def
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND NOT t.tgisinternal
       ORDER BY c.relname, t.tgname`,
    );

    return {
      tables: tables.rows,
      columns: columns.rows,
      constraints: constraints.rows,
      indexes: indexes.rows,
      triggers: triggers.rows,
    };
  } finally {
    await pool.end();
  }
}

describe("Schema Drift Check (Prisma migration vs docs/frostslot-schema.sql)", () => {
  const adminUrl = withDatabase(TEST_DATABASE_URL, "postgres");
  const prismaUrl = withDatabase(TEST_DATABASE_URL, PRISMA_DB);
  const sqlUrl = withDatabase(TEST_DATABASE_URL, SQL_DB);

  afterAll(async () => {
    const adminPool = new Pool({ connectionString: adminUrl, max: 1 });
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS ${PRISMA_DB} WITH (FORCE)`);
      await adminPool.query(`DROP DATABASE IF EXISTS ${SQL_DB} WITH (FORCE)`);
    } finally {
      await adminPool.end();
    }
  });

  it("HARNESS-DRIFT-01: prisma migrate deploy matches docs/frostslot-schema.sql identically", async () => {
    const adminPool = new Pool({ connectionString: adminUrl, max: 1 });
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS ${PRISMA_DB} WITH (FORCE)`);
      await adminPool.query(`DROP DATABASE IF EXISTS ${SQL_DB} WITH (FORCE)`);
      await adminPool.query(`CREATE DATABASE ${PRISMA_DB}`);
      await adminPool.query(`CREATE DATABASE ${SQL_DB}`);
    } finally {
      await adminPool.end();
    }

    // 1. Apply raw SQL directly to frostslot_drift_sql.
    const rawSqlPool = new Pool({ connectionString: sqlUrl, max: 1 });
    try {
      await rawSqlPool.query(readFileSync(SCHEMA_SQL_PATH, "utf8"));
    } finally {
      await rawSqlPool.end();
    }

    // 2. Apply Prisma migrations to frostslot_drift_prisma.
    await execFileAsync("bun", ["./node_modules/.bin/prisma", "migrate", "deploy"], {
      cwd: path.join(REPO_ROOT, "packages", "db"),
      env: { ...process.env, DATABASE_URL: prismaUrl },
    });

    const [fromPrisma, fromSql] = await Promise.all([
      inspectSchema(prismaUrl),
      inspectSchema(sqlUrl),
    ]);

    expect(fromPrisma.tables).toEqual(fromSql.tables);
    expect(fromPrisma.columns).toEqual(fromSql.columns);
    expect(fromPrisma.constraints).toEqual(fromSql.constraints);
    expect(fromPrisma.indexes).toEqual(fromSql.indexes);
    expect(fromPrisma.triggers).toEqual(fromSql.triggers);

    // Explicit guard assertions proving hand-written SQL constraints survived prisma migrate deploy.
    const indexNames = new Set(fromPrisma.indexes.map((i) => i.indexname));
    expect(indexNames.has("uq_incident_open")).toBe(true);
    expect(indexNames.has("uq_plan_approved")).toBe(true);
    expect(indexNames.has("ix_outbox_status")).toBe(true);

    const triggerNames = new Set(fromPrisma.triggers.map((t) => t.tgname));
    expect(triggerNames.has("trg_audit_immutable")).toBe(true);
    expect(triggerNames.has("trg_reset_demo_before_hub_delete")).toBe(true);

    const checkDefs = fromPrisma.constraints
      .filter((c) => c.relname === "trip_compartment" && c.contype === "c")
      .map((c) => c.def);
    expect(checkDefs.some((d) => d.includes("reserved") && d.includes("capacity"))).toBe(true);
  });
});
