import { Global, Module } from "@nestjs/common";

import { InFlightTracker } from "../test-support/in-flight.middleware";
import { ClockService } from "./clock.service";
import { DatabaseService } from "./database.service";
import { RedisService } from "./redis.service";

/**
 * Global singleton providers for injectable time, PostgreSQL pool/Prisma access,
 * fail-fast Redis access, and test-support metrics tracking.
 */
@Global()
@Module({
  providers: [ClockService, DatabaseService, RedisService, InFlightTracker],
  exports: [ClockService, DatabaseService, RedisService, InFlightTracker],
})
export class CommonModule {}
