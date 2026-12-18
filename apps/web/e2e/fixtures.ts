import { test as base, expect } from "@playwright/test";

export const test = base.extend<{ reset: void }>({
  reset: [
    async ({ request }, use) => {
      const res = await request.post("/api/test/reset");
      expect(res.ok()).toBeTruthy();
      await use();
    },
    { auto: true },
  ],
});

export { expect };
