/**
 * Idempotent pure-Prisma FrostSlot demo seed (`prisma db seed`).
 * Matches `docs/frostslot-seed.sql` totals exactly: 6 trucks, 12 compartments,
 * 48 / 86 reserved slots, 13 shipments (`SHP-1042`..`SHP-1007`).
 */

import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

import { PrismaClient } from "../prisma/generated/client";

type Zone = "CHILLED" | "FROZEN";

const HUBS = [
  { code: "DHK", name: "Dhaka", lat: 23.8103, lng: 90.4125 },
  { code: "CTG", name: "Chattogram", lat: 22.3569, lng: 91.7832 },
  { code: "KHL", name: "Khulna", lat: 22.8456, lng: 89.5403 },
  { code: "SYL", name: "Sylhet", lat: 24.8949, lng: 91.8687 },
] as const;

const LANES = [
  { origin: "DHK", dest: "CTG", distance_km: 250 },
  { origin: "DHK", dest: "KHL", distance_km: 270 },
  { origin: "DHK", dest: "SYL", distance_km: 240 },
] as const;

const PARTNERS = [
  { code: "PARTNER-A", name: "Partner A" },
  { code: "PARTNER-B", name: "Partner B" },
  { code: "PARTNER-C", name: "Partner C" },
  { code: "PARTNER-D", name: "Partner D" },
  { code: "PARTNER-E", name: "Partner E" },
] as const;

const TRUCKS = ["TRK-01", "TRK-02", "TRK-03", "TRK-04", "TRK-05", "TRK-06"] as const;

const TRIPS = [
  { truck: "TRK-01", dest: "CTG", depMin: -41, durMin: 270 },
  { truck: "TRK-02", dest: "KHL", depMin: 204, durMin: 300 },
  { truck: "TRK-03", dest: "CTG", depMin: -56, durMin: 270 },
  { truck: "TRK-04", dest: "CTG", depMin: -31, durMin: 270 },
  { truck: "TRK-05", dest: "SYL", depMin: 144, durMin: 270 },
  { truck: "TRK-06", dest: "CTG", depMin: 294, durMin: 270 },
] as const;

const COMPARTMENTS: ReadonlyArray<{ truck: string; zone: Zone; capacity: number; reserved: number }> = [
  { truck: "TRK-01", zone: "CHILLED", capacity: 10, reserved: 4 },
  { truck: "TRK-01", zone: "FROZEN", capacity: 6, reserved: 4 },
  { truck: "TRK-02", zone: "CHILLED", capacity: 8, reserved: 5 },
  { truck: "TRK-02", zone: "FROZEN", capacity: 6, reserved: 2 },
  { truck: "TRK-03", zone: "CHILLED", capacity: 8, reserved: 8 },
  { truck: "TRK-03", zone: "FROZEN", capacity: 4, reserved: 4 },
  { truck: "TRK-04", zone: "CHILLED", capacity: 8, reserved: 4 },
  { truck: "TRK-04", zone: "FROZEN", capacity: 6, reserved: 5 },
  { truck: "TRK-05", zone: "CHILLED", capacity: 10, reserved: 2 },
  { truck: "TRK-05", zone: "FROZEN", capacity: 6, reserved: 6 },
  { truck: "TRK-06", zone: "CHILLED", capacity: 8, reserved: 3 },
  { truck: "TRK-06", zone: "FROZEN", capacity: 6, reserved: 1 },
];

const SHIPMENTS: ReadonlyArray<{
  code: string;
  partner: string;
  dest: string;
  zone: Zone;
  pallets: number;
  deadlineMin: number;
  truck: string;
}> = [
  { code: "SHP-1042", partner: "PARTNER-A", dest: "CTG", zone: "CHILLED", pallets: 5, deadlineMin: 300, truck: "TRK-03" },
  { code: "SHP-1043", partner: "PARTNER-B", dest: "CTG", zone: "CHILLED", pallets: 3, deadlineMin: 300, truck: "TRK-03" },
  { code: "SHP-1037", partner: "PARTNER-C", dest: "CTG", zone: "CHILLED", pallets: 4, deadlineMin: 324, truck: "TRK-01" },
  { code: "SHP-1031", partner: "PARTNER-D", dest: "CTG", zone: "FROZEN", pallets: 5, deadlineMin: 474, truck: "TRK-04" },
  { code: "SHP-1029", partner: "PARTNER-A", dest: "SYL", zone: "FROZEN", pallets: 6, deadlineMin: 624, truck: "TRK-05" },
  { code: "SHP-1024", partner: "PARTNER-E", dest: "CTG", zone: "CHILLED", pallets: 3, deadlineMin: 744, truck: "TRK-06" },
  { code: "SHP-1001", partner: "PARTNER-B", dest: "CTG", zone: "FROZEN", pallets: 4, deadlineMin: 400, truck: "TRK-01" },
  { code: "SHP-1002", partner: "PARTNER-C", dest: "KHL", zone: "CHILLED", pallets: 5, deadlineMin: 540, truck: "TRK-02" },
  { code: "SHP-1003", partner: "PARTNER-D", dest: "KHL", zone: "FROZEN", pallets: 2, deadlineMin: 520, truck: "TRK-02" },
  { code: "SHP-1004", partner: "PARTNER-E", dest: "CTG", zone: "FROZEN", pallets: 4, deadlineMin: 450, truck: "TRK-03" },
  { code: "SHP-1005", partner: "PARTNER-A", dest: "CTG", zone: "CHILLED", pallets: 4, deadlineMin: 430, truck: "TRK-04" },
  { code: "SHP-1006", partner: "PARTNER-B", dest: "SYL", zone: "CHILLED", pallets: 2, deadlineMin: 480, truck: "TRK-05" },
  { code: "SHP-1007", partner: "PARTNER-C", dest: "CTG", zone: "FROZEN", pallets: 1, deadlineMin: 700, truck: "TRK-06" },
];

/**
 * Seeds the FrostSlot demo fleet via Prisma Client inside one transaction.
 *
 * @param prisma - Active PrismaClient instance.
 * @param now - Reference startup time ("T").
 * @returns `true` if inserted, `false` if hubs already existed.
 */
export async function seedDemoFleet(prisma: PrismaClient, now = new Date()): Promise<boolean> {
  const existingCount = await prisma.hub.count();
  if (existingCount > 0) {
    return false;
  }

  const plusMin = (m: number) => new Date(now.getTime() + m * 60_000);
  const bookedAt = plusMin(-90);

  await prisma.$transaction(async (tx) => {
    const hubIdByCode = new Map<string, number>();
    for (const h of HUBS) {
      const created = await tx.hub.create({ data: { code: h.code, name: h.name, lat: h.lat, lng: h.lng } });
      hubIdByCode.set(h.code, created.id);
    }

    const laneIdByDest = new Map<string, number>();
    for (const l of LANES) {
      const created = await tx.lane.create({
        data: {
          origin_hub_id: hubIdByCode.get(l.origin)!,
          destination_hub_id: hubIdByCode.get(l.dest)!,
          distance_km: l.distance_km,
        },
      });
      laneIdByDest.set(l.dest, created.id);
    }

    const partnerIdByCode = new Map<string, number>();
    for (const p of PARTNERS) {
      const created = await tx.partner.create({ data: { code: p.code, name: p.name } });
      partnerIdByCode.set(p.code, created.id);
    }

    const truckIdByCode = new Map<string, number>();
    for (const code of TRUCKS) {
      const created = await tx.truck.create({ data: { code } });
      truckIdByCode.set(code, created.id);
    }

    const tripByTruck = new Map<string, { id: bigint; laneId: number }>();
    for (const t of TRIPS) {
      const laneId = laneIdByDest.get(t.dest)!;
      const created = await tx.trip.create({
        data: {
          truck_id: truckIdByCode.get(t.truck)!,
          lane_id: laneId,
          departs_at: plusMin(t.depMin),
          eta: plusMin(t.depMin + t.durMin),
          status: t.depMin < 0 ? "EN_ROUTE" : "SCHEDULED",
        },
      });
      tripByTruck.set(t.truck, { id: created.id, laneId });
    }

    const compIdByKey = new Map<string, bigint>();
    for (const c of COMPARTMENTS) {
      const trip = tripByTruck.get(c.truck)!;
      const created = await tx.trip_compartment.create({
        data: {
          trip_id: trip.id,
          lane_id: trip.laneId,
          zone: c.zone,
          capacity: c.capacity,
          reserved: c.reserved,
        },
      });
      compIdByKey.set(`${c.truck}:${c.zone}`, created.id);
    }

    for (const s of SHIPMENTS) {
      const laneId = laneIdByDest.get(s.dest)!;
      const shipment = await tx.shipment.create({
        data: {
          code: s.code,
          partner_id: partnerIdByCode.get(s.partner)!,
          lane_id: laneId,
          zone: s.zone,
          pallets: s.pallets,
          deliver_by: plusMin(s.deadlineMin),
          booked_at: bookedAt,
        },
      });

      await tx.allocation.create({
        data: {
          shipment_id: shipment.id,
          trip_compartment_id: compIdByKey.get(`${s.truck}:${s.zone}`)!,
          zone: s.zone,
          lane_id: laneId,
          pallets: s.pallets,
          created_at: bookedAt,
        },
      });
    }
  });

  return true;
}

/**
 * Seeds the database via Prisma if not already seeded.
 *
 * @param connectionString - PostgreSQL connection URI.
 */
export async function seedIfEmpty(connectionString: string): Promise<boolean> {
  const pool = new Pool({ connectionString, max: 2 });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });
  try {
    return await seedDemoFleet(prisma);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

if (import.meta.main) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error("DATABASE_URL is required to run seed");
  }
  const inserted = await seedIfEmpty(dbUrl);
  console.log(inserted ? "Seeded FrostSlot demo fleet." : "FrostSlot demo fleet already seeded.");
}
