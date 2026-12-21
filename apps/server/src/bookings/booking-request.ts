import { createHash } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import * as z from "zod";

import type { CreateBookingInput } from "./bookings.service";

const bookingBodySchema = z.object({
  originHub: z.string().trim().min(1),
  destinationHub: z.string().trim().min(1),
  zone: z.enum(["CHILLED", "FROZEN"]),
  pallets: z.number(),
  deliverBy: z.string().trim().min(1),
  externalRef: z.string().trim().min(1).optional(),
});

/** Canonical idempotency request hash keyed by resolved numeric `partner.id`. */
export function computeBookingRequestHash(params: {
  partnerId: number;
  originHub: string;
  destinationHub: string;
  zone: "CHILLED" | "FROZEN";
  pallets: number;
  deliverBy: Date;
  externalRef: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        partnerId: params.partnerId,
        originHub: params.originHub,
        destinationHub: params.destinationHub,
        zone: params.zone,
        pallets: params.pallets,
        deliverBy: params.deliverBy.toISOString(),
        externalRef: params.externalRef,
      }),
    )
    .digest("hex");
}

export interface ParsedBookingRequest {
  idempotencyKey: string;
  partnerHeader: string;
  originHub: string;
  destinationHub: string;
  laneCode: string;
  zone: "CHILLED" | "FROZEN";
  pallets: number;
  deliverBy: Date;
  externalRef: string;
}

/** Shared validation for sync (`POST /api/bookings`) and async (`POST /api/bookings/async`). */
export function parseBookingRequest(input: CreateBookingInput): ParsedBookingRequest {
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!idempotencyKey) {
    throw new BadRequestException({ code: "MISSING_IDEMPOTENCY_KEY", message: "Idempotency-Key header is required" });
  }
  const partnerHeader = input.partnerHeader?.trim();
  if (!partnerHeader) {
    throw new BadRequestException({ code: "MISSING_PARTNER_ID", message: "X-Partner-Id header is required" });
  }
  const parsed = bookingBodySchema.safeParse(input.body);
  if (!parsed.success) {
    throw new BadRequestException({
      code: "INVALID_BOOKING_PAYLOAD",
      message: parsed.error.issues.map((i) => i.message).join("; "),
    });
  }
  const data = parsed.data;
  if (!data.externalRef) {
    throw new BadRequestException({ code: "MISSING_EXTERNAL_REF", message: "externalRef is required" });
  }
  if (!Number.isInteger(data.pallets) || data.pallets <= 0) {
    throw new BadRequestException({ code: "INVALID_PALLETS", message: "pallets must be a positive integer" });
  }
  const deliverBy = new Date(data.deliverBy);
  if (Number.isNaN(deliverBy.getTime())) {
    throw new BadRequestException({ code: "INVALID_DELIVER_BY", message: "deliverBy must be a valid ISO timestamp" });
  }
  return {
    idempotencyKey,
    partnerHeader,
    originHub: data.originHub,
    destinationHub: data.destinationHub,
    laneCode: `${data.originHub}-${data.destinationHub}`,
    zone: data.zone,
    pallets: data.pallets,
    deliverBy,
    externalRef: data.externalRef,
  };
}
