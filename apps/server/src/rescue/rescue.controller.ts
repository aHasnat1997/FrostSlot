import { Body, Controller, HttpCode, Inject, Param, Post } from "@nestjs/common";

import { DispatcherService } from "./dispatcher.service";

@Controller("api/incidents")
export class RescueController {
  constructor(
    @Inject(DispatcherService) private readonly dispatcherService: DispatcherService,
  ) {}

  @Post(":id/approve")
  @HttpCode(200)
  async approvePlan(@Param("id") incidentId: string, @Body() body: unknown) {
    return this.dispatcherService.approvePlan(incidentId, body);
  }

  @Post(":id/override")
  @HttpCode(200)
  async overridePlan(@Param("id") incidentId: string, @Body() body: unknown) {
    return this.dispatcherService.overridePlan(incidentId, body);
  }

  @Post(":id/pickup")
  @HttpCode(200)
  async completePickup(@Param("id") incidentId: string, @Body() body: unknown) {
    return this.dispatcherService.completePickup(incidentId, body);
  }
}
