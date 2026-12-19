import { Module } from "@nestjs/common";

import { DispatcherService } from "./dispatcher.service";
import { RescueController } from "./rescue.controller";

@Module({
  controllers: [RescueController],
  providers: [DispatcherService],
  exports: [DispatcherService],
})
export class RescueModule {}
