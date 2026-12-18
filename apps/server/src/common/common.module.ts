import { Global, Module } from "@nestjs/common";

import { ClockService } from "./clock.service";
import { DatabaseService } from "./database.service";

/**
 * Global singleton providers for injectable time and PostgreSQL pool/Prisma access.
 */
@Global()
@Module({
  providers: [ClockService, DatabaseService],
  exports: [ClockService, DatabaseService],
})
export class CommonModule {}
