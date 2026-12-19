import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import type { Response } from "express";

const PG_UNAVAILABLE_CODES = new Set([
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "08006", // connection_failure
  "08003", // connection_does_not_exist
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ECONNRESET",
]);

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Translates PostgreSQL disconnect/shutdown errors into clean HTTP 503 responses
 * and invalid bigint syntax (`22P02`) into clean HTTP 400 responses.
 */
@Catch()
export class PgErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    if (exception instanceof HttpException) {
      res.status(exception.getStatus()).json(exception.getResponse());
      return;
    }

    const code = extractErrorCode(exception);
    if (code === "22P02") {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: "INVALID_ID",
        message: "Malformed identifier syntax",
      });
      return;
    }

    if (code && PG_UNAVAILABLE_CODES.has(code)) {
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        code: "DB_UNAVAILABLE",
        message: "Database temporarily unavailable; please retry",
      });
      return;
    }

    const message = exception instanceof Error ? exception.message : "Internal server error";
    console.error("[Unhandled API error]", message);
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      code: "INTERNAL_SERVER_ERROR",
      message: "Unexpected server error",
    });
  }
}
