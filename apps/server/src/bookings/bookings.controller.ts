import { Body, Controller, Headers, HttpCode, Inject, Post } from "@nestjs/common";

import { BookingsService, type BookingResponse } from "./bookings.service";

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
  ): Promise<BookingResponse> {
    return this.bookingsService.createBooking({
      idempotencyKey,
      partnerHeader: partnerId,
      body,
    });
  }
}
