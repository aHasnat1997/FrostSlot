/**
 * Real PostgreSQL factory for constructing isolated hubs, lanes, partners, trucks,
 * trips, compartments, and shipments with allocations in QA tests.
 */

import type { Pool } from "pg";

import { TestClock } from "./clock";

export type ZoneType = "CHILLED" | "FROZEN";
export type HealthType = "HEALTHY" | "FAILED";
export type TripStatusType = "SCHEDULED" | "EN_ROUTE" | "COMPLETED" | "CANCELLED";
export type ShipmentStatusType =
  | "BOOKED"
  | "AT_RISK"
  | "RESCUE_APPROVED"
  | "RESCUED"
  | "STRANDED";

export interface HubRow {
  id: number;
  code: string;
  name: string;
}

export interface LaneRow {
  id: number;
  origin_hub_id: number;
  destination_hub_id: number;
  distance_km: number;
}

export interface PartnerRow {
  id: number;
  code: string;
  name: string;
  rate_limit_per_sec: number;
}

export interface TruckRow {
  id: number;
  code: string;
}

export interface TripRow {
  id: string;
  truck_id: number;
  lane_id: number;
  departs_at: Date;
  eta: Date;
  status: TripStatusType;
}

export interface CompartmentRow {
  id: string;
  trip_id: string;
  lane_id: number;
  zone: ZoneType;
  capacity: number;
  reserved: number;
  health: HealthType;
  version: number;
}

export interface ShipmentRow {
  id: string;
  code: string;
  partner_id: number;
  external_ref: string | null;
  lane_id: number;
  zone: ZoneType;
  pallets: number;
  status: ShipmentStatusType;
}

/**
 * Provides clean factory helpers that write real rows to PostgreSQL.
 */
export class FleetFactory {
  private readonly pool: Pool;
  private readonly clock: TestClock;
  private seq = 0;

  constructor(pool: Pool, clock: TestClock = new TestClock()) {
    this.pool = pool;
    this.clock = clock;
  }

  private nextSuffix(): string {
    this.seq += 1;
    return `${this.seq}`;
  }

  /** Creates a hub row and returns its ID, code, and name. */
  async createHub(input?: {
    code?: string;
    name?: string;
    lat?: number;
    lng?: number;
  }): Promise<HubRow> {
    const suffix = this.nextSuffix();
    const code = input?.code ?? `H${suffix}`;
    const name = input?.name ?? `Hub ${suffix}`;
    const res = await this.pool.query<HubRow>(
      `INSERT INTO hub (code, name, lat, lng)
       VALUES ($1, $2, $3, $4)
       RETURNING id, code, name`,
      [code, name, input?.lat ?? 23.81, input?.lng ?? 90.41],
    );
    return res.rows[0]!;
  }

  /** Creates a directed lane between two distinct hubs. */
  async createLane(
    originHubId: number,
    destinationHubId: number,
    distanceKm = 250,
  ): Promise<LaneRow> {
    const res = await this.pool.query<LaneRow>(
      `INSERT INTO lane (origin_hub_id, destination_hub_id, distance_km)
       VALUES ($1, $2, $3)
       RETURNING id, origin_hub_id, destination_hub_id, distance_km`,
      [originHubId, destinationHubId, distanceKm],
    );
    return res.rows[0]!;
  }

  /** Creates a B2B partner row. */
  async createPartner(input?: {
    code?: string;
    name?: string;
    rateLimitPerSec?: number;
  }): Promise<PartnerRow> {
    const suffix = this.nextSuffix();
    const code = input?.code ?? `PARTNER-${suffix}`;
    const name = input?.name ?? `Partner ${suffix}`;
    const res = await this.pool.query<PartnerRow>(
      `INSERT INTO partner (code, name, rate_limit_per_sec)
       VALUES ($1, $2, $3)
       RETURNING id, code, name, rate_limit_per_sec`,
      [code, name, input?.rateLimitPerSec ?? 50],
    );
    return res.rows[0]!;
  }

  /** Creates a refrigerated truck row. */
  async createTruck(code?: string): Promise<TruckRow> {
    const truckCode = code ?? `TRK-QA-${this.nextSuffix()}`;
    const res = await this.pool.query<TruckRow>(
      `INSERT INTO truck (code) VALUES ($1) RETURNING id, code`,
      [truckCode],
    );
    return res.rows[0]!;
  }

  /** Creates a scheduled or en-route trip on a lane. */
  async createTrip(input: {
    truckId: number;
    laneId: number;
    departsOffsetMin?: number;
    durationMin?: number;
    status?: TripStatusType;
  }): Promise<TripRow> {
    const departsOffset = input.departsOffsetMin ?? 60;
    const duration = input.durationMin ?? 180;
    const departsAt = this.clock.plusMinutes(departsOffset);
    const eta = this.clock.plusMinutes(departsOffset + duration);
    const status = input.status ?? (departsOffset < 0 ? "EN_ROUTE" : "SCHEDULED");

    const res = await this.pool.query<TripRow>(
      `INSERT INTO trip (truck_id, lane_id, departs_at, eta, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, truck_id, lane_id, departs_at, eta, status`,
      [input.truckId, input.laneId, departsAt, eta, status],
    );
    return res.rows[0]!;
  }

  /** Creates one zone compartment for a trip. */
  async createCompartment(input: {
    tripId: string;
    laneId: number;
    zone: ZoneType;
    capacity: number;
    reserved?: number;
    health?: HealthType;
  }): Promise<CompartmentRow> {
    const res = await this.pool.query<CompartmentRow>(
      `INSERT INTO trip_compartment (trip_id, lane_id, zone, capacity, reserved, health)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, trip_id, lane_id, zone, capacity, reserved, health, version`,
      [
        input.tripId,
        input.laneId,
        input.zone,
        input.capacity,
        input.reserved ?? 0,
        input.health ?? "HEALTHY",
      ],
    );
    return res.rows[0]!;
  }

  /**
   * Atomically creates a shipment and an ACTIVE allocation in a compartment,
   * updating `trip_compartment.reserved` in the same transaction so invariants hold.
   */
  async createShipmentWithAllocation(input: {
    partnerId: number;
    externalRef?: string | null;
    compartment: Pick<CompartmentRow, "id" | "lane_id" | "zone">;
    pallets: number;
    deadlineOffsetMin?: number;
    status?: ShipmentStatusType;
  }): Promise<{ shipment: ShipmentRow; allocationId: string }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const now = this.clock.now();
      const deliverBy = this.clock.plusMinutes(input.deadlineOffsetMin ?? 360);

      await client.query(
        `UPDATE trip_compartment
         SET reserved = reserved + $1, version = version + 1
         WHERE id = $2`,
        [input.pallets, input.compartment.id],
      );

      const shpRes = await client.query<ShipmentRow>(
        `INSERT INTO shipment (partner_id, external_ref, lane_id, zone, pallets, deliver_by, status, booked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, code, partner_id, external_ref, lane_id, zone, pallets, status`,
        [
          input.partnerId,
          input.externalRef ?? null,
          input.compartment.lane_id,
          input.compartment.zone,
          input.pallets,
          deliverBy,
          input.status ?? "BOOKED",
          now,
        ],
      );
      const shipment = shpRes.rows[0]!;

      const allocRes = await client.query<{ id: string }>(
        `INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)
         RETURNING id`,
        [
          shipment.id,
          input.compartment.id,
          input.compartment.zone,
          input.compartment.lane_id,
          input.pallets,
          now,
        ],
      );

      await client.query("COMMIT");
      return { shipment, allocationId: allocRes.rows[0]!.id };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
