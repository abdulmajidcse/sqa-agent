import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { createProject, signIn } from "./helpers";

let app: ElectronApplication;
let ui: Page;
let demo: RunningDemo;
let dataDir: string;

test.beforeAll(async () => {
  demo = await startDemoTarget({ otp: true });
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-"));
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

const invoke = (channel: string, payload?: unknown) =>
  ui.evaluate(
    ([c, p]) =>
      (window as unknown as { sqa: { invoke(c: string, p?: unknown): Promise<unknown> } }).sqa.invoke(c, p),
    [channel, payload] as const,
  );

/** The target page is a separate WebContentsView; Playwright sees it as another page. */
async function targetPage(urlPart: string) {
  for (let i = 0; i < 100; i++) {
    const page = app.windows().find((w) => w.url().includes(urlPart));
    if (page) return page;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no target page at ${urlPart}`);
}

test("journey 1: login flow with OTP takeover, honest statuses and reports", async () => {
  // The renderer gets only the narrow bridge: no Node, no require.
  expect(await ui.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe("undefined");
  expect(await ui.evaluate(() => Object.keys((window as unknown as { sqa: object }).sqa).sort())).toEqual([
    "invoke",
    "on",
  ]);

  await createProject(ui);
  // The browser starts hidden and opens by itself once the agent works on the site.
  await expect(ui.getByTestId("address-bar")).toHaveCount(0);
  await ui.getByLabel("Goal").fill(`Test the complete login flow of ${demo.url}/ and give me a report.`);
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("address-bar")).toBeVisible({ timeout: 60_000 });
  await signIn(ui);
  // The agent's cursor is drawn over the page (an app-owned overlay, not part of the site) and moves to each action.
  await expect
    .poll(
      () =>
        app.evaluate(async ({ webContents }) => {
          const overlay = webContents
            .getAllWebContents()
            .find((w) => w.getURL().startsWith("data:text/html"));
          return overlay
            ? ((await overlay.executeJavaScript('document.getElementById("c").style.transform')) as string)
            : "";
        }),
      { timeout: 60_000 },
    )
    .toMatch(/translate\(\d/);
  // SQA_E2E_SHOT=<path prefix> saves the page and the cursor overlay as PNGs, to check the cursor by eye.
  if (process.env.SQA_E2E_SHOT) {
    const shots = await app.evaluate(async ({ webContents }) => {
      const out: [string, string][] = [];
      for (const w of webContents.getAllWebContents()) {
        const kind = w.getURL().startsWith("data:") ? "cursor" : w.getURL().startsWith("http") ? "page" : "";
        if (kind) out.push([kind, (await w.capturePage()).toPNG().toString("base64")]);
      }
      return out;
    });
    for (const [kind, png] of shots)
      writeFileSync(`${process.env.SQA_E2E_SHOT}-${kind}.png`, Buffer.from(png, "base64"));
  }

  // The agent pauses for the verification code and hands the shared browser to the user.
  await expect(ui.getByTestId("user-input-prompt")).toContainText("verification code", { timeout: 60_000 });
  await expect(ui.getByTestId("controller")).toHaveText("You are in control");
  const target = await targetPage("/verify");

  // While the user holds control, guards still apply: an off-site link is blocked and a same-site popup becomes a
  // tab in the same session, never a separate window.
  const windowsBefore = (await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)) as number;
  // The off-site link is clicked from the popup tab, so the verification page keeps a clean navigation state.
  await target.evaluate((u) => window.open(u, "_blank"), `${demo.url}/help/contact`);
  await expect(ui.getByTestId("browser-tab")).toHaveCount(2);
  expect(await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)).toBe(windowsBefore);
  const popup = await targetPage("/help/contact");
  expect(await popup.evaluate(() => typeof (globalThis as { process?: unknown }).process)).toBe("undefined");
  await popup.evaluate(() => {
    const a = document.createElement("a");
    a.href = "https://partner.example.invalid/docs";
    a.textContent = "off-site";
    document.body.append(a);
    a.click();
  });
  await expect(ui.getByText("Blocked navigation to https://partner.example.invalid/docs")).toBeVisible();
  await expect.poll(() => popup.evaluate(() => location.pathname)).toBe("/help/contact");
  await target.evaluate(() => window.open("https://partner.example.invalid/popup", "_blank"));
  await expect(ui.getByText("Blocked navigation to https://partner.example.invalid/popup")).toBeVisible();
  // Closing the popup returns the session to the verification tab.
  await popup.evaluate(() => window.close());
  await expect(ui.getByTestId("browser-tab")).toHaveCount(0);

  const code = demo.state.lastOtp.get("qa.user@example.test")!;
  await target.getByRole("textbox", { name: /code/i }).fill(code);
  await target.getByRole("button", { name: /verify/i }).click();
  await target.waitForURL(/dashboard|orders|\/$/);
  await ui.getByRole("button", { name: "Return control" }).click();

  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  const rows = ui.getByTestId("cases").locator(".case-row");
  await expect(rows).toHaveCount(4);
  await expect(ui.getByTestId("cases").locator('.case-row[data-status="PASS"]')).toHaveCount(4);

  // Reports exist and the stored run never contains the password or the code.
  const run = (await ui.evaluate(async () => {
    const sqa = (window as unknown as { sqa: { invoke(c: string, p?: unknown): Promise<unknown> } }).sqa;
    const info = (await sqa.invoke("app:info")) as { activeRunId: string | null };
    const projects = (await sqa.invoke("projects:list")) as { id: string }[];
    const runs = (await sqa.invoke("runs:list", { projectId: projects[0]!.id })) as { id: string }[];
    return { info, detail: await sqa.invoke("runs:detail", { runId: runs[0]!.id }) };
  })) as { info: { activeRunId: string | null }; detail: { reports: { format: string }[] } };
  expect(run.info.activeRunId).toBeNull();
  expect(run.detail.reports.map((r) => r.format).sort()).toEqual(["html", "json", "junit", "playwright"]);
  const dump = JSON.stringify(run.detail);
  expect(dump).not.toContain("Correct-Horse-9");
  expect(dump).not.toContain(code);

  // IPC rejects malformed payloads.
  const err = await ui.evaluate(() =>
    (window as unknown as { sqa: { invoke(c: string, p?: unknown): Promise<unknown> } }).sqa
      .invoke("runs:start", { goal: 1 })
      .then(
        () => "accepted",
        (e: Error) => e.message,
      ),
  );
  expect(err).toContain("invalid runs:start payload");
});

test("memory: the agent's proposal is reviewed, corrected and confirmed by the user", async () => {
  // The login run above needed a one-time code; the agent proposed remembering that.
  const projectId = ((await invoke("projects:list")) as { id: string }[])[0]!.id;
  await ui.getByRole("button", { name: "Project knowledge" }).click();
  const dialog = ui.getByRole("dialog", { name: "Project knowledge" });
  await dialog.getByRole("tab", { name: "Memory" }).click();
  const list = dialog.getByTestId("memories");
  const proposed = list.locator('[data-status="proposed"]');
  await expect(proposed).toHaveCount(1);
  await expect(proposed).toContainText("Sign-in verification code");
  await expect(dialog.getByText("1 waiting for review.", { exact: false })).toBeVisible();

  await list.getByRole("button", { name: "Edit Sign-in verification code" }).click();
  await dialog
    .getByLabel("Memory text")
    .fill("A one-time code follows the password; ask the tester. key sk-ant-api03-LEAK0000000000000000");
  await dialog.getByRole("button", { name: "Save" }).click();
  await list.getByRole("button", { name: "Confirm" }).click();
  await expect(list.locator('[data-status="confirmed"]')).toContainText("ask the tester");
  // User edits are redacted before they are stored, like everything else.
  await expect(list).not.toContainText("LEAK0000");
  const rows = (await invoke("memory:list", { projectId })) as { confirmed: boolean; value: string }[];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.confirmed).toBe(true);
  expect(rows[0]!.value).not.toContain("LEAK0000");

  // Ids from elsewhere are rejected.
  const err = await invoke("memory:update", { projectId, memoryId: "mem_nope", confirmed: true }).then(
    () => "accepted",
    (e: Error) => e.message,
  );
  expect(err).toContain("unknown memory");
  await ui.keyboard.press("Escape");
});
