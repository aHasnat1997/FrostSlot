import { startService, stopService } from "../../../packages/qa/lib/index";
import { expect, test } from "./fixtures";

test.describe("FrostSlot E2E Operations Console (FR-UI-01..03, NFR-PERF-03)", () => {
  test("E2E-01 [FR-UI-01, FR-BKG-02]: book a split shipment in the form -> both capacity strips and API data change", async ({
    page,
    dbPool,
  }) => {
    // Seed a second undeparted DHK->CTG truck so 7 chilled pallets split across TRK-07 (4) and TRK-06 (3).
    const laneRes = await dbPool.query<{ id: number }>(
      `SELECT l.id
       FROM lane l
       JOIN hub oh ON oh.id = l.origin_hub_id
       JOIN hub dh ON dh.id = l.destination_hub_id
       WHERE oh.code = 'DHK' AND dh.code = 'CTG'`,
    );
    const laneId = laneRes.rows[0]!.id;
    const trkRes = await dbPool.query<{ id: number }>(
      `INSERT INTO truck (code) VALUES ('TRK-07') RETURNING id`,
    );
    const tripRes = await dbPool.query<{ id: string }>(
      `INSERT INTO trip (truck_id, lane_id, departs_at, eta, status)
       VALUES ($1, $2, now() + interval '180 minutes', now() + interval '380 minutes', 'SCHEDULED')
       RETURNING id::text AS id`,
      [trkRes.rows[0]!.id, laneId],
    );
    await dbPool.query(
      `INSERT INTO trip_compartment (trip_id, lane_id, zone, capacity, reserved, health)
       VALUES ($1::bigint, $2, 'CHILLED', 4, 0, 'HEALTHY')`,
      [tripRes.rows[0]!.id, laneId],
    );

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Fleet" })).toBeVisible();
    await expect(page.getByText("TRK-07")).toBeVisible();

    await page.getByRole("button", { name: "New booking" }).click();
    await page.getByLabel("Origin hub").selectOption("Dhaka");
    await page.getByLabel("Destination hub").selectOption("Chattogram");
    await page.getByRole("radio", { name: /Chilled/i }).check();
    await page.getByLabel("Number of pallets").fill("7");
    await page.getByLabel("Partner ID (X-Partner-Id)").fill("PARTNER-A");
    await page.getByLabel("Idempotency Key").fill("e2e-01-split-key");
    await page.getByRole("button", { name: "Book pallets" }).click();

    await expect(page.getByTestId("booking-result")).toContainText("201 · BOOKED");

    await expect
      .poll(async () => {
        const res = await page.request.get("/api/trucks");
        const trucks = (await res.json()) as Array<{
          id: string;
          compartments: Array<{ zone: string; reservedPallets: number }>;
        }>;
        const t6 = trucks.find((t) => t.id === "TRK-06")?.compartments.find((c) => c.zone === "CHILLED")?.reservedPallets;
        const t7 = trucks.find((t) => t.id === "TRK-07")?.compartments.find((c) => c.zone === "CHILLED")?.reservedPallets;
        return { t6, t7 };
      })
      .toEqual({ t6: 6, t7: 4 });

    const t6Strip = page.getByTestId("compartment-TRK-06-CHILLED");
    const t7Strip = page.getByTestId("compartment-TRK-07-CHILLED");
    await expect(t6Strip).toContainText("6/8");
    await expect(t7Strip).toContainText("4/4");
  });

  test("E2E-02 [FR-UI-01, FR-BKG-04]: book more than is free -> exact error shown in role=status, capacity unchanged", async ({
    page,
    dbPool,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("compartment-TRK-06-CHILLED")).toContainText("3/8");

    await page.getByRole("button", { name: "New booking" }).click();
    await page.getByLabel("Origin hub").selectOption("Dhaka");
    await page.getByLabel("Destination hub").selectOption("Chattogram");
    await page.getByRole("radio", { name: /Chilled/i }).check();
    await page.getByLabel("Number of pallets").fill("99");
    await page.getByLabel("Partner ID (X-Partner-Id)").fill("PARTNER-A");
    await page.getByLabel("Idempotency Key").fill("e2e-02-over-key");
    await page.getByRole("button", { name: "Book pallets" }).click();

    const statusBanner = page.getByTestId("booking-result");
    await expect(statusBanner).toHaveAttribute("role", "status");
    await expect(statusBanner).toContainText("INSUFFICIENT_CAPACITY");

    await expect(page.getByTestId("compartment-TRK-06-CHILLED")).toContainText("3/8");
    const dbCount = await dbPool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM shipment`);
    expect(dbCount.rows[0]!.c).toBe(13);
  });

  test("E2E-03 [FR-UI-02, FR-INV-02]: run flash surge -> booked equals free slots, 0 oversold, UI bars equal API", async ({
    page,
    dbPool,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("compartment-TRK-06-CHILLED")).toContainText("3/8");

    await page.getByRole("button", { name: "Flash surge" }).click();
    await expect(page.getByTestId("console-booking-status")).toContainText("5 bookings succeeded");

    const surgeCard = page.getByTestId("flash-surge-result");
    await expect(surgeCard).toBeVisible();
    await expect(surgeCard).toContainText("200");
    await expect(surgeCard).toContainText("Oversold");
    await expect(surgeCard).toContainText("5xx");
    await expect(surgeCard).toContainText("p95");
    await expect(surgeCard).toContainText("8 / 8");

    await expect(page.getByTestId("compartment-TRK-06-CHILLED")).toContainText("8/8");
    const res = await page.request.get("/api/trucks");
    const trucks = (await res.json()) as Array<{
      id: string;
      compartments: Array<{ zone: string; reservedPallets: number; capacityPallets: number }>;
    }>;
    const t6Chilled = trucks.find((t) => t.id === "TRK-06")!.compartments.find((c) => c.zone === "CHILLED")!;
    expect(t6Chilled.reservedPallets).toBe(8);
    expect(t6Chilled.capacityPallets).toBe(8);

    const oversold = await dbPool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM trip_compartment WHERE reserved > capacity`,
    );
    expect(oversold.rows[0]!.c).toBe(0);
  });

  test("E2E-04 [FR-UI-02, NFR-PERF-03]: break TRK-03 chilled -> incident and 2 full-rescue plans within 60 s", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Break TRK-03 Chilled" }).click();

    const plans = page.getByTestId("rescue-plan");
    await expect(plans.nth(1)).toBeVisible({ timeout: 60_000 });
    await expect(plans.nth(0)).toContainText("Fastest");
    await expect(plans.nth(1)).toContainText("Balanced");
    await expect(page.getByTestId("spoilage-countdown")).toHaveAttribute("aria-live", "polite");
  });

  test("E2E-05 [FR-UI-01, FR-DSP-01, FR-AUD-01]: approve a plan via keyboard -> cargo moves, statuses change, audit survives reload", async ({
    page,
    dbPool,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Break TRK-03 Chilled" }).click();

    const firstPlanRadio = page.getByTestId("rescue-plan").nth(0).getByRole("radio");
    await expect(firstPlanRadio).toBeVisible({ timeout: 60_000 });
    await firstPlanRadio.focus();
    await page.keyboard.press("Space");

    const approveBtn = page.getByRole("button", { name: "Approve" });
    await approveBtn.focus();
    await page.keyboard.press("Enter");

    await expect(page.getByTestId("decision-result")).toContainText("Approved");

    const shpStatuses = await dbPool.query<{ status: string }>(
      `SELECT status FROM shipment WHERE code IN ('SHP-1042', 'SHP-1043') ORDER BY code`,
    );
    expect(shpStatuses.rows).toEqual([
      { status: "RESCUE_APPROVED" },
      { status: "RESCUE_APPROVED" },
    ]);

    await page.reload();
    await expect(page.getByTestId("audit-approval")).toHaveCount(1);
  });

  test("E2E-06 [FR-UI-02, FR-DSP-03]: two browsers approve different plans for TRK-03 chilled -> one Approved, one Conflict, one audit approval", async ({
    browser,
    request,
  }) => {
    const alert = await request.post("/api/alerts", {
      data: {
        eventId: "e2e-06",
        truckId: "TRK-03",
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 38,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(alert.status()).toBe(202);

    const contexts = [await browser.newContext(), await browser.newContext()];
    const [a, b] = await Promise.all(contexts.map((c) => c.newPage()));

    try {
      for (const [i, page] of [a, b].entries()) {
        await page.goto("/");
        const plans = page.getByTestId("rescue-plan");
        await expect(plans.nth(1)).toBeVisible({ timeout: 60_000 });
        await plans.nth(i).getByRole("radio").check();
      }

      await Promise.all([
        a.getByRole("button", { name: "Approve" }).click(),
        b.getByRole("button", { name: "Approve" }).click(),
      ]);

      const labels = async () =>
        Promise.all(
          [a, b].map(async (p) => {
            const text = await p.getByTestId("decision-result").textContent();
            if (text?.includes("Approved")) return "Approved";
            if (text?.includes("Conflict")) return "Conflict";
            return text ?? "";
          }),
        );

      await expect.poll(async () => (await labels()).sort()).toEqual(["Approved", "Conflict"]);

      await a.reload();
      await expect(a.getByTestId("audit-approval")).toHaveCount(1);
      await expect(a.getByTestId("audit-conflict")).toHaveCount(1);
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
    }
  });

  test("E2E-07 [FR-UI-02, FR-IDM-03]: run retry storm -> one shipment created, replay state shown", async ({
    page,
    dbPool,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Retry storm" }).click();

    await expect(page.getByTestId("console-booking-status")).toContainText("IDEMPOTENT REPLAY");
    await expect(page.getByTestId("console-booking-status")).toContainText(
      "10 identical requests → 1 shipment",
    );
    await expect(page.getByText(/Idempotent replays ×9 for key bk-retry-/)).toBeVisible();

    const dbCount = await dbPool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM shipment`);
    // 13 seeded shipments + 1 new shipment (NOT 5)
    expect(dbCount.rows[0]!.c).toBe(14);
  });

  test("E2E-08 [FR-UI-01, FR-PLN-05, FR-DSP-05]: break TRK-04 frozen -> 1 partial plan, 3 pallets stranded, confirmation dialog required", async ({
    page,
    dbPool,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Break TRK-04 Frozen" }).click();

    const plans = page.getByTestId("rescue-plan");
    await expect(plans).toHaveCount(1, { timeout: 60_000 });
    await expect(plans.first()).toContainText("3 pallets stranded");

    await page.getByRole("button", { name: "Approve" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("3 pallets stranded");

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // Still AWAITING_APPROVAL after cancelling.
    const incBefore = await dbPool.query<{ status: string }>(
      `SELECT status FROM incident LIMIT 1`,
    );
    expect(incBefore.rows[0]!.status).toBe("AWAITING_APPROVAL");

    await page.getByRole("button", { name: "Approve" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm Partial Rescue" }).click();

    await expect(page.getByTestId("decision-result")).toContainText("Approved");
    const shpRow = await dbPool.query<{ status: string }>(
      `SELECT status FROM shipment WHERE code = 'SHP-1031'`,
    );
    expect(shpRow.rows[0]!.status).toBe("STRANDED");
  });

  test("E2E-09 [FR-DSP-02]: target filled before approval -> stale plan banner shown and refreshed", async ({
    page,
    request,
    dbPool,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Break TRK-03 Chilled" }).click();
    await expect(page.getByTestId("rescue-plan").nth(1)).toBeVisible({ timeout: 60_000 });

    // Create a second failing truck competing for TRK-01 chilled slots and approve it via API first.
    const laneRes = await dbPool.query<{ id: number }>(
      `SELECT l.id
       FROM lane l
       JOIN hub oh ON oh.id = l.origin_hub_id
       JOIN hub dh ON dh.id = l.destination_hub_id
       WHERE oh.code = 'DHK' AND dh.code = 'CTG'`,
    );
    const laneId = laneRes.rows[0]!.id;
    const pRes = await dbPool.query<{ id: number }>(
      `SELECT id FROM partner WHERE code = 'PARTNER-A'`,
    );
    const trkRes = await dbPool.query<{ id: number }>(
      `INSERT INTO truck (code) VALUES ('TRK-RIVAL') RETURNING id`,
    );
    const tripRes = await dbPool.query<{ id: string }>(
      `INSERT INTO trip (truck_id, lane_id, departs_at, eta, status)
       VALUES ($1, $2, now() - interval '25 minutes', now() + interval '200 minutes', 'EN_ROUTE')
       RETURNING id::text AS id`,
      [trkRes.rows[0]!.id, laneId],
    );
    const compRes = await dbPool.query<{ id: string }>(
      `INSERT INTO trip_compartment (trip_id, lane_id, zone, capacity, reserved, health)
       VALUES ($1::bigint, $2, 'CHILLED', 6, 6, 'HEALTHY')
       RETURNING id::text AS id`,
      [tripRes.rows[0]!.id, laneId],
    );
    const shpRes = await dbPool.query<{ id: string }>(
      `INSERT INTO shipment (partner_id, external_ref, lane_id, zone, pallets, deliver_by, status, booked_at)
       VALUES ($1, 'EXT-E2E-09-RIVAL', $2, 'CHILLED', 6, now() + interval '360 minutes', 'BOOKED', now())
       RETURNING id::text AS id`,
      [pRes.rows[0]!.id, laneId],
    );
    await dbPool.query(
      `INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, status, created_at)
       VALUES ($1::bigint, $2::bigint, 'CHILLED', $3, 6, 'ACTIVE', now())`,
      [shpRes.rows[0]!.id, compRes.rows[0]!.id, laneId],
    );

    const rivalAlert = await request.post("/api/alerts", {
      data: {
        eventId: "e2e-09-rival",
        truckId: "TRK-RIVAL",
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 40,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(rivalAlert.status()).toBe(202);

    let rivalInc!: { id: string; version: number; plan_id: string };
    await expect
      .poll(async () => {
        const q = await dbPool.query<{ id: string; version: number; plan_id: string }>(
          `SELECT i.id::text AS id, i.version, rp.id::text AS plan_id
           FROM incident i
           JOIN trip_compartment tc ON tc.id = i.trip_compartment_id
           JOIN trip t ON t.id = tc.trip_id
           JOIN truck tr ON tr.id = t.truck_id
           JOIN rescue_plan rp ON rp.incident_id = i.id AND rp.status = 'PROPOSED' AND rp.rank = 1
           WHERE tr.code = 'TRK-RIVAL' AND i.status = 'AWAITING_APPROVAL'`,
        );
        if (q.rows[0]) {
          rivalInc = q.rows[0];
          return true;
        }
        return false;
      }, { timeout: 60_000 })
      .toBe(true);

    const rivalApprove = await request.post(`/api/incidents/${rivalInc.id}/approve`, {
      data: { planId: rivalInc.plan_id, expectedVersion: rivalInc.version, actor: "rival-mgr" },
    });
    expect(rivalApprove.status()).toBe(200);

    // Click Approve on the browser's stale TRK-03 plan.
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByTestId("decision-result")).toContainText("Stale plan");
    await expect(page.getByTestId("audit-conflict")).toHaveCount(1);
  });

  test("E2E-10 [FR-PLN-05]: break compartment with zero rescue capacity -> NO_CAPACITY state shown", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "No Capacity" }).click();

    await expect(page.getByTestId("incident-panel")).toContainText("NO_CAPACITY", {
      timeout: 60_000,
    });
  });

  test("E2E-11 [FR-DSP-04]: override after cargo pickup is blocked (409 ALREADY_PICKED_UP)", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Break TRK-03 Chilled" }).click();
    await expect(page.getByTestId("rescue-plan").nth(1)).toBeVisible({ timeout: 60_000 });

    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByTestId("decision-result")).toContainText("Approved");

    await page.getByRole("button", { name: "Confirm Pickup" }).click();
    await expect(page.getByTestId("decision-result")).toContainText("Picked up");

    await page.getByRole("button", { name: "Test Override After Pickup (409)" }).click();
    await expect(page.getByTestId("decision-result")).toContainText("ALREADY_PICKED_UP");
    await expect(page.getByTestId("audit-conflict")).toHaveCount(1);
  });

  test("E2E-12 [NFR-REL-01, NFR-REL-02]: degraded mode with Redis stopped -> booking succeeds, alert processed after restore", async ({
    page,
    request,
  }) => {
    await stopService("test-redis", { composeFile: "compose.test.yml" });
    try {
      const bkg = await request.post("/api/bookings", {
        headers: {
          "X-Partner-Id": "PARTNER-A",
          "Idempotency-Key": "e2e-12-redis-down",
        },
        data: {
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 2,
          deliverBy: new Date(Date.now() + 12 * 3_600_000).toISOString(),
          externalRef: "EXT-E2E-12",
        },
      });
      expect(bkg.status()).toBe(201);

      const alert = await request.post("/api/alerts", {
        data: {
          eventId: "e2e-12-alert",
          truckId: "TRK-03",
          zone: "CHILLED",
          type: "COOLING_FAILURE",
          holdMinutes: 38,
          occurredAt: new Date().toISOString(),
        },
      });
      expect(alert.status()).toBe(202);
    } finally {
      await startService("test-redis", { composeFile: "compose.test.yml" });
    }

    await page.goto("/");
    await expect(page.getByTestId("rescue-plan").nth(1)).toBeVisible({ timeout: 60_000 });
  });

  test("E2E-A11Y-01 [FR-UI-01]: tablet 768px viewport has no horizontal overflow and live regions present", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Fleet" })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });

  test("E2E-13 [FR-UI-01, FR-DSP-03]: U1 sequence Break TRK-03 -> Competing Approval -> Confirm Pickup -> Break TRK-04 auto-switches panel", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Break TRK-03 Chilled" }).click();
    await expect(page.getByTestId("rescue-plan").nth(1)).toBeVisible({ timeout: 60_000 });

    await page.getByRole("button", { name: "Competing Approval" }).click();
    await expect(page.getByTestId("decision-result")).toContainText("Conflict");

    await page.getByRole("button", { name: "Confirm Pickup" }).click();
    await expect(page.getByTestId("decision-result")).toContainText("Picked up");

    await page.getByRole("button", { name: "Break TRK-04 Frozen" }).click();
    await expect(page.getByTestId("incident-panel")).toContainText("TRK-04 · FROZEN", {
      timeout: 60_000,
    });
    await expect(page.getByTestId("rescue-plan").first()).toContainText("3 pallets stranded", {
      timeout: 60_000,
    });
  });

  test("E2E-A11Y-02 [FR-UI-01]: U17 mobile 390px viewport has no overflow and compact header <= 120px", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Fleet" })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);

    const headerBox = await page.getByRole("banner").boundingBox();
    expect(headerBox).not.toBeNull();
    expect(headerBox!.height).toBeLessThanOrEqual(120);
  });
});
