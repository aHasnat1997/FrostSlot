/**
 * Helpers for extracting Prisma and underlying PostgreSQL SQLSTATE error codes
 * without relying on raw SQL or driver-specific types.
 */

export function extractPrismaErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function extractDriverErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const rec = err as {
    code?: unknown;
    cause?: { code?: unknown; originalCode?: unknown };
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown; code?: unknown } } };
  };
  const driverOrig = rec.meta?.driverAdapterError?.cause?.originalCode;
  if (typeof driverOrig === "string") return driverOrig;
  const driverCode = rec.meta?.driverAdapterError?.cause?.code;
  if (typeof driverCode === "string") return driverCode;
  const causeOrig = rec.cause?.originalCode;
  if (typeof causeOrig === "string") return causeOrig;
  const causeCode = rec.cause?.code;
  if (typeof causeCode === "string") return causeCode;
  if (typeof rec.code === "string") return rec.code;
  return undefined;
}

export function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    extractPrismaErrorCode(err) === "P2002" ||
    extractDriverErrorCode(err) === "23505"
  );
}

export function isPgCheckViolation(err: unknown): boolean {
  return extractDriverErrorCode(err) === "23514";
}

export function isPgOrPrismaUnavailable(err: unknown): boolean {
  const unavailable = new Set([
    "P1001",
    "P1002",
    "P1008",
    "P1017",
    "57P01",
    "57P02",
    "57P03",
    "08006",
    "08003",
    "08001",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ECONNRESET",
  ]);
  const pCode = extractPrismaErrorCode(err);
  const dCode = extractDriverErrorCode(err);
  return Boolean((pCode && unavailable.has(pCode)) || (dCode && unavailable.has(dCode)));
}
