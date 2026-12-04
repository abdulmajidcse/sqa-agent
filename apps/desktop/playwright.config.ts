import { defineConfig } from "@playwright/test";

// Drives the built app (run `pnpm build` first; `pnpm test:e2e` does). Against the local demo target only.
export default defineConfig({
  testDir: "./e2e",
  timeout: 180_000,
  expect: { timeout: 30_000 },
  workers: 1,
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
});
