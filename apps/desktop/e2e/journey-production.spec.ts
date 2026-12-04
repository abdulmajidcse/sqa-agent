import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { chooseMode, createProject, signIn } from "./helpers";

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

test("journey 2 in Read-only mode: approval dialog for downloads, changes skipped, no data changed", async () => {
  await createProject(ui);
  await chooseMode(ui, "Read-only");
  await ui.getByLabel("Goal").fill(`Discover and test the order flow on ${demo.url}/`);
  await ui.getByRole("button", { name: "Start run" }).click();
  await signIn(ui);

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

  // Downloads need approval in Read-only mode: the dialog shows the action and why it asks.
  const dialog = ui.getByTestId("approval-dialog");
  await expect(dialog).toBeVisible({ timeout: 90_000 });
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

test("Auto mode: the agent never stops to ask, and changes go through", async () => {
  await ui.getByTestId("new-chat").click();
  await chooseMode(ui, "Auto");
  await ui.getByLabel("Goal").fill("Discover and test the order flow.");
  await ui.getByRole("button", { name: "Start run" }).click();
  // The site is the project's from the first chat, and the project's browser profile is still signed in.
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  await expect(ui.getByTestId("approval-dialog")).toHaveCount(0);
  expect(demo.state.orders.some((o) => o.customer.startsWith("QA-AUTO"))).toBe(true);
});
