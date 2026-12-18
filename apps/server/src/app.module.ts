import { type MiddlewareConsumer, Module, type NestModule } from "@nestjs/common";

import { AppController } from "./app.controller";
import { AppService } from "./app.service";
import { BookingsModule } from "./bookings/bookings.module";
import { CommonModule } from "./common/common.module";
import { HealthController } from "./health.controller";
import { InFlightMiddleware, InFlightTracker } from "./test-support/in-flight.middleware";
import { TestSupportController } from "./test-support/test-support.controller";
import { TrpcModule } from "./trpc/trpc.module";

@Module({
  imports: [CommonModule, BookingsModule, TrpcModule],
  controllers: [AppController, HealthController, TestSupportController],
  providers: [AppService, InFlightTracker],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(InFlightMiddleware).forRoutes("*");
  }
}
