import { BadRequestException } from "@nestjs/common";

const POSITIVE_BIGINT_RE = /^\d+$/;

/**
 * Validates that a route or body identifier is a positive base-10 integer
 * string before casting to PostgreSQL `bigint`, returning 400 instead of 500
 * (`22P02`) on malformed input.
 */
export function assertPositiveBigIntId(value: string, label = "id"): string {
  const trimmed = value.trim();
  if (!POSITIVE_BIGINT_RE.test(trimmed) || BigInt(trimmed) <= 0n) {
    throw new BadRequestException({
      code: "INVALID_ID",
      message: `Invalid ${label}: expected a positive integer identifier`,
    });
  }
  return trimmed;
}
