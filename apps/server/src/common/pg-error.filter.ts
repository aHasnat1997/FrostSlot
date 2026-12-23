import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import type { Response } from "express";

import {
  extractDriverErrorCode,
  isPgOrPrismaUnavailable,
} from "./prisma-errors";

/**
 * Translates PostgreSQL/Prisma disconnect/shutdown errors into clean HTTP 503
 * responses and invalid bigint syntax (`22P02`) into clean HTTP 400 responses.
 */
@Catch()
export class PgErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    if (exception instanceof HttpException) {
      res.status(exception.getStatus()).json(exception.getResponse());
      return;
    }

    const code = extractDriverErrorCode(exception);
    if (code === "22P02") {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: "INVALID_ID",
        message: "Malformed identifier syntax",
      });
      return;
    }

    if (isPgOrPrismaUnavailable(exception)) {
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
