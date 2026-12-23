import dotenv from "dotenv";
import path from "node:path";
import { defineConfig } from "prisma/config";

dotenv.config({
  path: path.resolve(import.meta.dirname, ".env"),
  quiet: true,
});
dotenv.config({
  path: path.resolve(import.meta.dirname, "../../apps/server/.env"),
  quiet: true,
});

/**
 * `prisma generate` runs as a postinstall hook on a fresh clone, before any
 * `.env` exists. Generation never opens a connection, so a placeholder URL is
 * safe there. Commands that do connect (`migrate deploy`, `db seed`) still
 * receive the real `DATABASE_URL` from the environment or `.env`.
 */
const GENERATE_ONLY_PLACEHOLDER_URL =
  "postgresql://placeholder:placeholder@localhost:5432/placeholder";

export default defineConfig({
  schema: path.join("prisma", "schema"),
  migrations: {
    path: path.join("prisma", "migrations"),
    seed: "bun run ./src/seed.ts",
  },
  datasource: {
    url: process.env.DATABASE_URL ?? GENERATE_ONLY_PLACEHOLDER_URL,
  },
});
