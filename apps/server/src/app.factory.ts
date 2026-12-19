import "reflect-metadata";
import { env } from "@FrostSlot/env/server";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

import { AppModule } from "./app.module";
import { PgErrorFilter } from "./common/pg-error.filter";
import { setupSwaggerDocs } from "./docs/swagger-ui";

/**
 * Creates a configured NestJS application instance with FrostSlot CORS headers.
 * Shared by production `src/index.ts` and real-HTTP integration/concurrency tests.
 */
export async function createApp(options?: { logger?: false }): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    logger: options?.logger === false ? false : undefined,
  });

  app.useGlobalFilters(new PgErrorFilter());

  app.enableCors({
    origin: env.CORS_ORIGIN,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Idempotency-Key", "X-Partner-Id", "X-Client-Id"],
    exposedHeaders: [
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "X-RateLimit-Refill-Seconds",
      "Retry-After",
      "X-Idempotent-Replay",
    ],
  });

  setupSwaggerDocs(app);

  return app;
}
