import { Controller, Get, Inject } from "@nestjs/common";

import { DatabaseService } from "./common/database.service";

@Controller("api/health")
export class HealthController {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
  ) {}

  @Get()
  async getHealth() {
    await this.db.pool.query("SELECT 1");
    return {
      status: "ok",
      db: "ok",
      timestamp: new Date().toISOString(),
    };
  }
}
