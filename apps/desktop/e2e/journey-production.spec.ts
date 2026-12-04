import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";

let app: ElectronApplication;
let ui: Page;
let demo: RunningDemo;
let dataDir: string;

test.beforeAll(async () => {
  // No OTP here: the production journey is about approvals and the read-only scope.
  demo = await startDemoTarget({ otp: false });
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-prod-"));
  app = await electron.launch({
    args: [join(import.meta.dirname, "..")],
    env: { ...process.env, SQA_DATA_DIR: dataDir, SQA_ENABLE_MOCK: "1", ELECTRON_RENDERER_URL: "" },
  });
  ui = await app.firstWindow();
  await ui.waitForLoadState("domcontentloaded");
});

test.afterAll(async () => {
  await app?.close();
  await demo?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("journey 2 on production: approval dialog, read-only scope, no data changed", async () => {
  await ui.getByTestId("new-project").click();
  await ui.getByLabel("Target URL").fill(`${demo.url}/`);
  await ui.getByText("Production", { exact: true }).click();
  await ui.getByLabel("Test account username (optional)").fill("qa.user@example.test");
  await ui.getByLabel("Test account password (optional)").fill("Correct-Horse-9");
  await ui.getByRole("button", { name: "Create project" }).click();
  await expect(ui.getByTestId("env-badge").first()).toHaveText("Production");

  await ui.getByLabel("Goal").fill("Discover and test the order flow.");
  await ui.getByRole("button", { name: "Start run" }).click();

  // The target view is sandboxed: no Node in the page.
  const target = await (async () => {
    for (let i = 0; i < 100; i++) {
      const p = app.windows().find((w) => w.url().startsWith(demo.url));
      if (p) return p;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("target page not found");
  })();
  expect(await target.evaluate(() => typeof (globalThis as { process?: unknown }).process)).toBe("undefined");
  expect(await target.evaluate(() => typeof (window as unknown as { sqa?: unknown }).sqa)).toBe("undefined");

  // Downloads need approval in production: the dialog shows the action, domain and environment.
  const dialog = ui.getByTestId("approval-dialog");
  await expect(dialog).toBeVisible({ timeout: 90_000 });
  await expect(dialog).toContainText("production");
  await expect(dialog).toContainText("download");
  await dialog.getByRole("button", { name: "Allow once" }).click();

  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  const cases = ui.getByTestId("cases");
  await expect(cases.locator(".case-row", { hasText: "State change" }).first()).toHaveAttribute(
    "data-status",
    "SKIPPED",
  );
  await expect(cases.locator(".case-row", { hasText: "Export downloads a file" })).toHaveAttribute(
    "data-status",
    "PASS",
  );
  // Nothing in the target changed.
  expect(demo.state.orders.find((o) => o.id === "ORD-1001")!.status).toBe("Pending");
  expect(demo.state.orders.every((o) => !o.customer.startsWith("QA-AUTO"))).toBe(true);
});
