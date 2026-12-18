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
| E2E-02 | Book more than is free | Error shown, capacity unchanged |
| E2E-03 | Run flash surge | 10 success shown, API invariant holds |
| E2E-04 | Break a truck | Incident and plans within 60 s |
| E2E-05 | Approve a plan | Cargo on new truck, audit entry, still there after reload |
| E2E-06 | Two browsers approve different plans | One success, one conflict, one audit entry |
| E2E-07 | Run retry storm | One shipment |
| E2E-08 | Break a truck with too little rescue space | Stranded count shown, confirmation required |

## Example: competing dispatchers

```ts
import { test, expect } from "./fixtures";

test("E2E-06 only one dispatcher decision wins", async ({ browser, request }) => {
  const alert = await request.post("/api/alerts", {
    data: {
      eventId: "e2e-06",
      truckId: "TRK-01",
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

The seed must give TRK-01 at least two valid rescue options. Both pages must load the plan before either clicks, so they send the same version.

## Resilience check
Run this as a script outside Playwright: stop Redis (`docker compose stop redis`), book through the API (expect 201), send an alert (expect 202), start Redis, then poll until the incident appears.

## Done when
- All scenarios pass 5 times in a row.
- A fresh clone passes with the commands above.
- CI uploads the Playwright report on failure.
