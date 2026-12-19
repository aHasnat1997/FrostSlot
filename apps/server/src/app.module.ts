import { type MiddlewareConsumer, Module, type NestModule } from "@nestjs/common";

import { AlertsModule } from "./alerts/alerts.module";
import { AppController } from "./app.controller";
import { AppService } from "./app.service";
import { BookingsModule } from "./bookings/bookings.module";
import { CommonModule } from "./common/common.module";
import { TokenBucketMiddleware } from "./common/token-bucket.middleware";
import { ConsoleModule } from "./console/console.module";
import { HealthController } from "./health.controller";
import { RealtimeModule } from "./realtime/realtime.module";
import { InFlightMiddleware } from "./test-support/in-flight.middleware";
import { RescueModule } from "./rescue/rescue.module";
import { TestSupportController } from "./test-support/test-support.controller";
import { TrpcModule } from "./trpc/trpc.module";

@Module({
  imports: [
    CommonModule,
    BookingsModule,
    AlertsModule,
    RescueModule,
    ConsoleModule,
    RealtimeModule,
    TrpcModule,
  ],
  controllers: [AppController, HealthController, TestSupportController],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(InFlightMiddleware, TokenBucketMiddleware).forRoutes("*");
  }
}
