import { Body, Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";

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

  @Get("console/invariants")
  async getInvariants() {
    return this.consoleService.getInvariants();
  }

  @Post("console/audit/replays")
  @HttpCode(201)
  async recordReplayBatchAudit(
    @Body()
    body: {
      idempotencyKey?: unknown;
      replayCount?: unknown;
      totalRequests?: unknown;
      shipmentCode?: unknown;
      actor?: unknown;
    },
  ) {
    return this.consoleService.recordReplayBatchAudit(body ?? {});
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
