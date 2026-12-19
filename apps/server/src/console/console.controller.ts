import { Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";

import { ConsoleService } from "./console.service";

@Controller("api")
export class ConsoleController {
  constructor(@Inject(ConsoleService) private readonly consoleService: ConsoleService) {}

  @Get("trucks")
  async listTrucks() {
    return this.consoleService.listTrucks();
  }

  @Get("console/snapshot")
  async getSnapshot() {
    return this.consoleService.getSnapshot();
  }

  @Post("incidents/:id/replan")
  @HttpCode(202)
  async requestReplan(@Param("id") incidentId: string) {
    return this.consoleService.requestReplan(incidentId);
  }

  @Post("system/jobs/:id/retry")
  @HttpCode(200)
  async retryFailedJob(@Param("id") failureId: string) {
    return this.consoleService.retryFailedJob(failureId);
  }
}
