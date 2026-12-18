# FrostSlot: Playwright E2E Guide

## What makes a test real
- It runs against the full Compose stack: web, API, worker, PostgreSQL and Redis.
- No `page.route` mocks and no stubbed responses.
- It asserts what the user sees **and** what the server stored.
- It would fail if the feature broke. Break the feature once to check.

## Setup

```ts
// playwright.config.ts
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  workers: 1,            // one shared database
  fullyParallel: false,
  retries: 0,            // a flaky test is a bug
  timeout: 90_000,
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
```

```bash
docker compose up --build -d --wait
bunx playwright install chromium
bunx playwright test
bunx playwright test --repeat-each=5   # flakiness check
```

Adjust the port to match the scaffold.

## Test data
`POST /api/test/reset` restores a known seed. It clears PostgreSQL, Redis keys and queues, and works only when `DEMO_MODE=true`. Say in the README that this is for the demo only.

### Demo seed and clock
Seed timestamps are relative to startup time `T` (offsets in minutes). Default booking deadline in the demo is `23:00`.

| Truck | Departure | Chilled | Frozen | Destination |
|---|---|---|---|---|
| `TRK-01` | departed `T-41` | `4/10` | `4/6` | Chattogram |
| `TRK-02` | departs `T+204` | `5/8` | `2/6` | Khulna |
| `TRK-03` | departed `T-56` | `8/8` | `4/4` | Chattogram |
| `TRK-04` | departed `T-31` | `4/8` | `5/6` | Chattogram |
| `TRK-05` | departs `T+144` | `2/10` | `6/6` | Sylhet |
| `TRK-06` | departs `T+294` | `3/8` | `1/6` | Chattogram |

- Totals: `48 / 86` reserved; healthy free capacity at start: `38` slots.
- `TRK-03` chilled cargo spoilage deadline: `T+38 min`.
- `TRK-04` frozen cargo spoilage deadline: `T+21 min`.

```ts
// e2e/fixtures.ts
import { test as base, expect } from "@playwright/test";

export const test = base.extend<{ reset: void }>({
  reset: [async ({ request }, use) => {
    const res = await request.post("/api/test/reset");
    expect(res.ok()).toBeTruthy();
    await use();
  }, { auto: true }],
});
export { expect };
```

## Writing rules
- Locate by role and label first; use `data-testid` for repeated cards and counters.
- Use web-first assertions such as `await expect(locator).toHaveText()`.
- For background work use `expect.poll`. Never use `waitForTimeout`.
- Set up state through the API and test the behavior through the UI.
- One behavior per test, and no test depends on another.

## Scenarios

| ID | Steps | Must assert |
|---|---|---|
| E2E-01 | Book a split shipment in the form | Both capacity bars and API data change |
| E2E-02 | Book more than is free | Exact error message shown in `role="status"`, capacity bars unchanged |
| E2E-03 | Run flash surge | Booked equals free slots, 0 oversold, UI bars equal API |
| E2E-04 | Break `TRK-03` chilled | Incident and plans within 60 s |
| E2E-05 | Approve a plan | Cargo on new truck, shipment statuses change, audit entry survives reload |
| E2E-06 | Two browsers approve different plans for `TRK-03` chilled | One `Approved`, one `Conflict`, one audit approval |
| E2E-07 | Run retry storm | One shipment, replay state shown |
| E2E-08 | Break `TRK-04` frozen | One partial plan, `"3 pallets stranded"`, confirmation dialog required before approving |
| E2E-09 | Target filled before approval | Stale plan banner shown and refreshed plans rendered |
| E2E-10 | Break compartment with zero rescue capacity | `NO_CAPACITY` incident state shown |
| E2E-11 | Override after cargo pickup | Override blocked (`409 ALREADY_PICKED_UP`) |
| E2E-12 | Degraded mode: stop Redis from the test | Booking still works, restore Redis in `finally`, alert processed after restore |

## Example: competing dispatchers

```ts
import { test, expect } from "./fixtures";

test("E2E-06 only one dispatcher decision wins", async ({ browser, request }) => {
  const alert = await request.post("/api/alerts", {
    data: {
      eventId: "e2e-06",
      truckId: "TRK-03",
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      occurredAt: new Date().toISOString(),
    },
  });
  expect(alert.status()).toBe(202);

  const contexts = [await browser.newContext(), await browser.newContext()];
  const [a, b] = await Promise.all(contexts.map((c) => c.newPage()));

  for (const [i, page] of [a, b].entries()) {
    await page.goto("/");
    const plans = page.getByTestId("rescue-plan");
    await expect(plans.nth(1)).toBeVisible({ timeout: 60_000 });
    await plans.nth(i).getByRole("radio").check();
  }

  await Promise.all(
    [a, b].map((p) => p.getByRole("button", { name: "Approve" }).click()),
  );

  const results = async () =>
    Promise.all(
      [a, b].map((p) => p.getByTestId("decision-result").textContent()),
    );
  await expect
    .poll(async () => (await results()).sort())
    .toEqual(["Approved", "Conflict"]);

  await a.reload();
  await expect(a.getByTestId("audit-approval")).toHaveCount(1);

  await Promise.all(contexts.map((c) => c.close()));
});
```

The seed gives `TRK-03` chilled two full-rescue plans. Both pages must load the plan before either clicks, so they send the same version.

## Resilience check
Covered automatically in `E2E-12` (and runnable standalone): stop Redis (`docker compose stop redis`), book through the API (expect 201), send an alert (expect 202), restore Redis in `finally`, then poll until the incident appears.

## Done when
- All scenarios pass 5 times in a row.
- A fresh clone passes with the commands above.
- CI uploads the Playwright report on failure.
