import { Body, Controller, Get, HttpCode, Inject, Param, Post } from "@nestjs/common";

import { type AlertIngestResponse, AlertsService } from "./alerts.service";

@Controller("api")
export class AlertsController {
  constructor(@Inject(AlertsService) private readonly alertsService: AlertsService) {}

  @Post("alerts")
  @HttpCode(202)
  async ingestAlert(@Body() body: unknown): Promise<AlertIngestResponse> {
    return this.alertsService.ingestAlert(body);
  }

  @Get("incidents/:id")
  async getIncident(@Param("id") id: string) {
    return this.alertsService.getIncident(id);
  }
}
