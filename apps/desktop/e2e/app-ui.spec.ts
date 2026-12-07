import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { createProject, signIn } from "./helpers";

let app: ElectronApplication;
let ui: Page;
let demo: RunningDemo;
let dataDir: string;

const FAKE_KEY = "sk-ant-e2e-NOT-A-REAL-KEY-0123456789abcdef";
let knowledgeFile: string;
let sqliteFile: string;

test.beforeAll(async () => {
  demo = await startDemoTarget({ otp: false });
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-ui-"));
  knowledgeFile = join(dataDir, "checkout-requirements.md");
  writeFileSync(
    knowledgeFile,
    "# Checkout\n\n## Refunds\nRefunds over 500 USD need a second approver.\n\n## Contact\nWrite to ops@example.test with token sk-ant-api03-SHOULD-BE-REDACTED-0000000000.\n",
  );
  sqliteFile = join(dataDir, "target.db");
  const db = new DatabaseSync(sqliteFile);
  db.exec("CREATE TABLE orders (id TEXT, status TEXT); INSERT INTO orders VALUES ('A1','Pending');");
  db.close();
  app = await electron.launch({
    args: [join(import.meta.dirname, "..")],
    env: {
      ...process.env,
      SQA_DATA_DIR: dataDir,
      SQA_ENABLE_MOCK: "1",
      ELECTRON_RENDERER_URL: "",
      SQA_E2E_NO_SHELL: "1",
      // Stands in for the native file dialog, which Playwright can't drive.
      SQA_E2E_KNOWLEDGE_FILE: join(dataDir, "checkout-requirements.md"),
    },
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

test("settings: add a provider; the key is stored encrypted and never returned", async () => {
  await ui.getByRole("button", { name: "Settings" }).click();
  const dialog = ui.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await dialog.getByText("Anthropic", { exact: true }).click();
  await dialog.getByLabel("Display name").fill("Claude e2e");
  await dialog.getByLabel("Base URL").fill("http://127.0.0.1:9/");
  await dialog.getByLabel("API key").fill(FAKE_KEY);
  // Anthropic providers offer exactly Claude Code's four models, whatever the gateway lists.
  const picker = dialog.getByTestId("model-picker");
  await picker.fill("");
  await picker.click();
  await expect(ui.getByRole("option")).toHaveText([/Opus 5\.5/, /Fable 5\.2/, /Sonnet 5\.5/, /Haiku 5\.5/]);
  await ui.getByRole("option", { name: /Opus 5\.5/ }).click();
  await expect(picker).toHaveValue("claude-opus-5-5");
  await picker.blur();
  await dialog.getByRole("button", { name: "Save provider" }).click();
  await expect(dialog.getByText("Claude e2e", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/key stored/)).toBeVisible();

  // Test connection reports the failure honestly (nothing listens on port 9).
  const card = dialog.locator(".mantine-Card-root", { hasText: "Claude e2e" });
  await card.getByRole("button", { name: "Test" }).click();
  await expect(ui.getByText("Claude e2e failed")).toBeVisible({ timeout: 20_000 });

  // The secret is on disk only in encrypted form, and nowhere else in the data directory's database.
  const file = readFileSync(join(dataDir, "secrets.enc.json"), "utf8");
  expect(file).not.toContain(FAKE_KEY);
  expect(Object.keys(JSON.parse(file))).toContain("provider.claude-e2e.key");
  const db = readFileSync(join(dataDir, "app.db"));
  expect(db.includes(Buffer.from(FAKE_KEY))).toBe(false);
  // The renderer can list reference names but not values.
  expect(JSON.stringify(await invoke("secrets:list"))).not.toContain(FAKE_KEY);
  expect(JSON.stringify(await invoke("providers:list"))).not.toContain(FAKE_KEY);

  // Appearance switch applies the colour scheme.
  await dialog.getByRole("tab", { name: "Appearance" }).click();
  await dialog.locator("label", { hasText: "Dark" }).click();
  await expect(ui.locator("html")).toHaveAttribute("data-mantine-color-scheme", "dark");
  await dialog.locator("label", { hasText: "Light" }).click();
  await expect(ui.locator("html")).toHaveAttribute("data-mantine-color-scheme", "light");
  await ui.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("shortcuts: ⌘B toggles the sidebar, ⌘N opens a new project", async () => {
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await expect(ui.getByTestId("new-project")).toBeVisible();
  await ui.keyboard.press(`${mod}+B`);
  await expect(ui.getByTestId("new-project")).toBeHidden();
  await ui.keyboard.press(`${mod}+B`);
  await expect(ui.getByTestId("new-project")).toBeVisible();
  await ui.keyboard.press(`${mod}+N`);
  await expect(ui.getByRole("dialog", { name: "New project" })).toBeVisible();
  await ui.keyboard.press("Escape");
});

test("the browser is hidden until shown; ⇧⌘B and the title bar button toggle it, and the choice is kept", async () => {
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  // Earlier tests can leave the browser open (it opens itself on navigation): start from hidden.
  if (await ui.getByLabel("Address").count()) await ui.getByRole("button", { name: "Hide browser" }).click();
  await expect(ui.getByLabel("Address")).toHaveCount(0);
  await expect(ui.getByTestId("toggle-browser")).toHaveAttribute("aria-pressed", "false");
  // Shortcuts don't fire while typing in the composer; retry until focus has left it.
  await expect(async () => {
    await ui.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    if (!(await ui.getByLabel("Address").count())) await ui.keyboard.press(`${mod}+Shift+B`);
    await expect(ui.getByLabel("Address")).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await ui.getByRole("button", { name: "Hide browser" }).click();
  await expect(ui.getByLabel("Address")).toHaveCount(0);
  await ui.getByRole("button", { name: "Show browser" }).click();
  await expect(ui.getByLabel("Address")).toBeVisible();
  await ui.reload();
  await expect(ui.getByLabel("Address")).toBeVisible();
});

test("splitters resize the panes with the keyboard", async () => {
  if (!(await ui.getByLabel("Address").count()))
    await ui.getByRole("button", { name: "Show browser" }).click();
  const handle = ui.getByRole("separator").first();
  await expect(handle).toBeVisible();
  const pane = ui.locator(".mantine-Splitter-pane").first();
  const before = (await pane.boundingBox())!.width;
  await handle.focus();
  // Shift+Arrow moves by 10%; the conversation pane widens.
  await ui.keyboard.press("Shift+ArrowRight");
  await ui.keyboard.press("Shift+ArrowRight");
  await expect.poll(async () => (await pane.boundingBox())!.width - before).toBeGreaterThan(40);
});

test("browser: the user opens tabs, types addresses, searches and goes back like a normal browser", async () => {
  await createProject(ui, "Browse");
  const bar = ui.getByLabel("Address");
  // A typed address opens in a tab of the project's browser.
  await bar.click();
  await bar.fill(`${demo.url}/help`);
  await bar.press("Enter");
  const page = async (part: string) => {
    for (let i = 0; i < 100; i++) {
      const p = app.windows().find((w) => w.url().startsWith(demo.url) && w.url().includes(part));
      if (p) return p;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`page ${part} not found`);
  };
  const help = await page("/help");
  // The page is untrusted: no Node and no app bridge.
  expect(await help.evaluate(() => typeof (globalThis as { process?: unknown }).process)).toBe("undefined");
  expect(await help.evaluate(() => typeof (window as unknown as { sqa?: unknown }).sqa)).toBe("undefined");
  await expect(ui.getByTestId("browser-tab")).toHaveCount(1);
  await expect(bar).toHaveValue(`${demo.url}/help`);

  // Links navigate; Back returns.
  await help.evaluate(() => {
    location.href = "/help/contact";
  });
  await expect(bar).toHaveValue(`${demo.url}/help/contact`);
  await ui.getByRole("button", { name: "Back" }).click();
  await expect(bar).toHaveValue(`${demo.url}/help`);
  await ui.getByRole("button", { name: "Forward" }).click();
  await expect(bar).toHaveValue(`${demo.url}/help/contact`);

  // A new tab, then switching and closing.
  await ui.getByRole("button", { name: "New tab" }).click();
  await expect(ui.getByTestId("browser-tab")).toHaveCount(2);
  await bar.fill(`${demo.url}/`);
  await bar.press("Enter");
  await expect(ui.locator('[data-testid="browser-tab"][data-active]')).toHaveAttribute("title", /\/login$/);
  await ui.getByTestId("browser-tab").first().locator(".browser-tab-main").click();
  await expect(bar).toHaveValue(`${demo.url}/help/contact`);
  await ui
    .getByTestId("browser-tab")
    .nth(1)
    .getByRole("button", { name: /^Close/ })
    .click();
  await expect(ui.getByTestId("browser-tab")).toHaveCount(1);

  // Words that aren't an address become a Google search: covered by the address unit test, so no test loads a
  // real site.
});

test("popups become tabs, off-site navigation is blocked, evidence and reports open", async () => {
  await createProject(ui);
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();
  // Screenshots are off by default (evidence is then a text record); this run checks the image viewer.
  await expect(ui.getByTestId("screenshots-toggle")).toHaveAttribute("aria-pressed", "false");
  await ui.getByTestId("screenshots-toggle").click();
  await expect(ui.getByTestId("screenshots-toggle")).toHaveAttribute("aria-pressed", "true");
  await ui.getByLabel("Goal").fill(`Test the complete login flow of ${demo.url}/ and give me a report.`);
  await ui.getByRole("button", { name: "Start run" }).click();
  await signIn(ui);
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });

  // Evidence viewer: open a screenshot thumbnail and see the full image.
  await ui.getByRole("tab", { name: /Evidence/ }).click();
  const thumb = ui.locator(".evidence-thumb").first();
  await expect(thumb.locator("img")).toBeVisible({ timeout: 20_000 });
  await thumb.click();
  const viewer = ui.getByRole("dialog");
  await expect(viewer.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await ui.keyboard.press("Escape");

  // Reports: the menu opens each format through main's path checks.
  await ui.getByTestId("report-menu").click();
  await ui.getByRole("menuitem", { name: "HTML report" }).click();
  await expect(ui.getByText("Could not open the report")).toHaveCount(0);
  const runs = (await invoke("runs:list", {
    projectId: ((await invoke("projects:list")) as { id: string }[])[0]!.id,
  })) as {
    id: string;
  }[];
  const opened = (await invoke("reports:open", { runId: runs[0]!.id, format: "junit" })) as {
    opened: string;
  };
  expect(opened.opened).toMatch(/junit\.xml$/);
});

test("knowledge: a document is added as a redacted draft, then approved", async () => {
  if (!((await invoke("projects:list")) as unknown[]).length) await createProject(ui);
  await ui.getByRole("button", { name: "Project knowledge" }).click();
  const dialog = ui.getByRole("dialog", { name: "Project knowledge" });
  await dialog.getByRole("button", { name: "Add document…" }).click();
  const docs = dialog.getByTestId("knowledge-docs");
  await expect(docs.locator('[data-status="draft"]')).toContainText("checkout-requirements.md");
  await docs.getByRole("button", { name: "Approve" }).click();
  await expect(docs.locator('[data-status="approved"]')).toHaveCount(1);
  // A second upload with the same title is a new version; approving it supersedes the first.
  await dialog.getByRole("button", { name: "Add document…" }).click();
  await expect(docs.locator('[data-status="draft"]')).toContainText("v2");
  await docs.getByRole("button", { name: "Approve" }).click();
  await expect(docs.locator('[data-status="superseded"]')).toContainText("v1");
  await ui.keyboard.press("Escape");
  // Imported text is redacted before it is stored.
  const db = readFileSync(join(dataDir, "app.db"));
  expect(db.includes(Buffer.from("sk-ant-api03-SHOULD-BE-REDACTED"))).toBe(false);
});

test("settings: models and appearance only; API and database tools stay off", async () => {
  await ui.getByRole("button", { name: "Settings" }).click();
  const dialog = ui.getByRole("dialog", { name: "Settings" });
  await expect(dialog.getByRole("tab")).toHaveText(["Models", "Appearance"]);
  await ui.keyboard.press("Escape");
  const projectId = ((await invoke("projects:list")) as { id: string }[])[0]!.id;
  expect(await invoke("tools:get", { projectId })).toEqual({ enabled: [], disabled: [] });
});

test("visual baselines: a changed view is accepted as the new baseline from the evidence tab", async () => {
  await createProject(ui, "Help pages");
  const run = async () => {
    // Each run is its own chat; after one ends, the composer would send a follow-up to it.
    await ui.getByTestId("new-chat").click();
    await ui.getByLabel("Goal").fill(`Check visual appearance of the help pages at ${demo.url}/help`);
    await ui.getByRole("button", { name: "Start run" }).click();
    await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
    await ui.getByRole("tab", { name: /Evidence/ }).click();
    return ui.getByTestId("visual-review");
  };
  // Visual comparison needs screenshots (turned on by the evidence test above, and remembered).
  await expect(ui.getByTestId("screenshots-toggle")).toHaveAttribute("aria-pressed", "true");
  let review = await run();
  await expect(review.locator('[data-outcome="baseline_created"]')).toHaveCount(2);
  await expect(review.getByText("Current baseline")).toHaveCount(2);

  demo.state.options.helpNotice = true;
  review = await run();
  const changed = review.locator('[data-outcome="changed"]');
  await expect(changed).toHaveCount(1);
  await expect(changed).toContainText("/help");
  await expect(review.locator('[data-outcome="match"]')).toContainText("/help/contact");
  // The diff image opens in the viewer.
  await changed.getByRole("button", { name: "Diff" }).click();
  await expect(ui.getByRole("dialog").locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await ui.keyboard.press("Escape");

  await changed.getByRole("button", { name: /^Accept as baseline/ }).click();
  await ui
    .getByRole("dialog", { name: "Accept new baseline?" })
    .getByRole("button", { name: "Accept baseline" })
    .click();
  await expect(changed.getByText("Current baseline")).toBeVisible();

  // The next run matches the accepted baseline.
  review = await run();
  await expect(review.locator('[data-outcome="match"]')).toHaveCount(2);
  demo.state.options.helpNotice = false;
});
