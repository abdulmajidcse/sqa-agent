import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";

// axe-core is a dependency of browser-runtime (it audits target pages); reuse it to audit the app itself.
const require = createRequire(join(import.meta.dirname, "../../../packages/browser-runtime/package.json"));
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

let app: ElectronApplication;
let ui: Page;
let dataDir: string;

test.beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-a11y-"));
  app = await electron.launch({
    args: [join(import.meta.dirname, "..")],
    env: {
      ...process.env,
      SQA_DATA_DIR: dataDir,
      SQA_ENABLE_MOCK: "1",
      ELECTRON_RENDERER_URL: "",
      SQA_E2E_NO_SHELL: "1",
    },
  });
  ui = await app.firstWindow();
  await ui.waitForLoadState("domcontentloaded");
  // Evaluated over CDP, so the renderer's CSP does not apply; axe is only present during the test.
  await ui.evaluate(AXE);
});

test.afterAll(async () => {
  await app?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

interface Violation {
  id: string;
  impact: string | null;
  help: string;
  nodes: { target: string[]; failureSummary?: string }[];
}

async function audit(context?: string): Promise<string[]> {
  const violations = await ui.evaluate(async (ctx) => {
    const axe = (
      window as unknown as { axe: { run(c: unknown, o: unknown): Promise<{ violations: unknown[] }> } }
    ).axe;
    const r = await axe.run(ctx ? document.querySelector(ctx) : document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
    return r.violations;
  }, context);
  return (violations as Violation[]).map(
    (v) =>
      `${v.impact}: ${v.id} (${v.help}) at ${v.nodes.map((n) => `${n.target.join(" ")}${n.failureSummary ? ` [${n.failureSummary.replace(/\s+/g, " ")}]` : ""}`).join(", ")}`,
  );
}

for (const scheme of ["light", "dark"] as const) {
  test(`main window has no WCAG 2.1 AA violations (${scheme})`, async () => {
    await ui.emulateMedia({ colorScheme: scheme });
    await expect(ui.getByRole("button", { name: "Settings" })).toBeVisible();
    expect(await audit()).toEqual([]);
  });
}

test("settings dialog has no WCAG 2.1 AA violations", async () => {
  await ui.getByRole("button", { name: "Settings" }).click();
  const dialog = ui.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  // Wait out the open transition: mid-fade text is translucent and axe would measure the wrong contrast.
  await ui.waitForFunction(() => document.getAnimations().length === 0);
  await expect(ui.locator(".mantine-Modal-content")).toHaveCSS("opacity", "1");
  expect(await audit('[role="dialog"]')).toEqual([]);
  await ui.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("every interactive control has an accessible name", async () => {
  const unnamed = await ui.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, [role=button]")]
      .filter((el) => el.offsetParent !== null)
      .filter((el) => {
        const name =
          el.getAttribute("aria-label") ||
          el.getAttribute("aria-labelledby") ||
          el.getAttribute("title") ||
          (el as HTMLInputElement).labels?.[0]?.textContent ||
          el.textContent;
        return !name?.trim();
      })
      .map((el) => el.outerHTML.slice(0, 120)),
  );
  expect(unnamed).toEqual([]);
});
