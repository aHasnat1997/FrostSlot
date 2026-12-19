import { Module } from "@nestjs/common";

import { ConsoleModule } from "../console/console.module";
import { RealtimeService } from "./realtime.service";

@Module({
  imports: [ConsoleModule],
  providers: [RealtimeService],
  exports: [RealtimeService],
})
export class RealtimeModule {}
