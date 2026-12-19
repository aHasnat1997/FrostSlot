import type { Response } from "express";
import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Res,
} from "@nestjs/common";

import { type BookingResponse, BookingsService } from "./bookings.service";

@Controller("api/bookings")
export class BookingsController {
  constructor(
    @Inject(BookingsService) private readonly bookingsService: BookingsService,
  ) {}

  @Post()
  @HttpCode(201)
  async createBooking(
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Headers("x-partner-id") partnerId: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BookingResponse> {
    try {
      const result = await this.bookingsService.createBooking({
        idempotencyKey,
        partnerHeader: partnerId,
        body,
      });
      res.status(result.status);
      if (result.replay) {
        res.setHeader("X-Idempotent-Replay", "true");
      }
      return result.body;
    } catch (err) {
      if (err instanceof HttpException && err.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
        const payload = err.getResponse() as { retryAfter?: number };
        res.setHeader("Retry-After", String(payload?.retryAfter ?? 1));
      }
      throw err;
    }
  }
}
