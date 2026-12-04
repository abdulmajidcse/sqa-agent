import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { createProject, signIn } from "./helpers";

let app: ElectronApplication;
let ui: Page;
let demo: RunningDemo;
let dataDir: string;

const FAKE_KEY = "sk-ant-e2e-DELETE-ME-NOT-A-REAL-KEY-0123456789";
/** A 1×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test.beforeAll(async () => {
  demo = await startDemoTarget({ otp: false });
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-composer-"));
  const spec = join(dataDir, "login-spec.md");
  writeFileSync(spec, "# Login\n\n## Lockout\nFive wrong passwords lock the account for 15 minutes.\n");
  const shot = join(dataDir, "screen.png");
  writeFileSync(shot, Buffer.from(PNG, "base64"));
  const notes = join(dataDir, "notes.txt");
  writeFileSync(notes, "Check the footer links too.\n");
  app = await electron.launch({
    args: [join(import.meta.dirname, "..")],
    env: {
      ...process.env,
      SQA_DATA_DIR: dataDir,
      SQA_ENABLE_MOCK: "1",
      ELECTRON_RENDERER_URL: "",
      SQA_E2E_NO_SHELL: "1",
      // Stand in for the native file dialogs.
      SQA_E2E_KNOWLEDGE_FILE: spec,
      SQA_E2E_ATTACH_FILES: [shot, notes].join(delimiter),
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

test("settings: a saved provider is deleted after confirmation, with its stored key", async () => {
  await ui.getByRole("button", { name: "Settings" }).click();
  const dialog = ui.getByRole("dialog", { name: "Settings" });
  await dialog.getByText("Anthropic", { exact: true }).click();
  await dialog.getByLabel("Display name").fill("Throwaway");
  await dialog.getByLabel("API key").fill(FAKE_KEY);
  await dialog.getByRole("button", { name: "Save provider" }).click();
  const card = dialog.locator(".mantine-Card-root", { hasText: "Throwaway" });
  await expect(card).toBeVisible();
  expect(await invoke("secrets:list")).toContain("provider.throwaway.key");

  // Keeping it first changes nothing.
  await card.getByRole("button", { name: "Delete Throwaway" }).click();
  await card.getByRole("button", { name: "Keep" }).click();
  await expect(card.getByRole("button", { name: "Edit Throwaway" })).toBeVisible();
  await card.getByRole("button", { name: "Delete Throwaway" }).click();
  await card.getByRole("button", { name: "Delete provider" }).click();
  await expect(dialog.locator(".mantine-Card-root", { hasText: "Throwaway" })).toHaveCount(0);
  const list = (await invoke("providers:list")) as { displayName: string }[];
  expect(list.map((p) => p.displayName)).not.toContain("Throwaway");
  expect(await invoke("secrets:list")).not.toContain("provider.throwaway.key");
  expect(readFileSync(join(dataDir, "secrets.enc.json"), "utf8")).not.toContain("provider.throwaway.key");
  await ui.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("knowledge: a document version is deleted after confirmation", async () => {
  await createProject(ui);
  await ui.getByRole("button", { name: "Project knowledge" }).click();
  const dialog = ui.getByRole("dialog", { name: "Project knowledge" });
  const docs = dialog.getByTestId("knowledge-docs");
  // Two versions; deleting the newest makes v1 current again.
  await dialog.getByRole("button", { name: "Add document…" }).click();
  await docs.getByRole("button", { name: "Approve" }).click();
  await dialog.getByRole("button", { name: "Add document…" }).click();
  await docs.getByRole("button", { name: "Approve" }).click();
  await expect(docs.locator('[data-status="superseded"]')).toContainText("v1");

  await docs.getByRole("button", { name: "Delete login-spec.md v2" }).click();
  await docs.getByRole("button", { name: "Keep" }).click();
  await expect(docs.locator("[data-status]")).toHaveCount(2);
  await docs.getByRole("button", { name: "Delete login-spec.md v2" }).click();
  await docs.getByRole("button", { name: "Delete v2" }).click();
  await expect(docs.locator("[data-status]")).toHaveCount(1);
  await expect(docs.locator('[data-status="approved"]')).toContainText("v1");
  await ui.keyboard.press("Escape");
});

test("composer: files, pasted images and @-mentioned documents go to the agent with a long goal", async () => {
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();

  // The paperclip opens the file dialog (stubbed with an image and a text file).
  await ui.getByRole("button", { name: "Attach files" }).click();
  const chips = ui.getByTestId("attachment-chip");
  await expect(chips).toHaveCount(2);
  await expect(chips.first().locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(chips.nth(1)).toContainText("notes.txt");
  // Removing a chip drops that file.
  await chips.nth(1).getByRole("button", { name: "Remove notes.txt" }).click();
  await expect(chips).toHaveCount(1);

  // Pasting an image attaches it.
  await ui.getByLabel("Goal").focus();
  await ui.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
    document
      .querySelector('textarea[aria-label="Goal"]')!
      .dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(chips).toHaveCount(2);

  // `@` lists the project's documents; picking one inserts the mention.
  const goal = ui.getByLabel("Goal");
  await goal.fill(`Check visual appearance of the main pages of ${demo.url}/ using @log`);
  await goal.press("End");
  await goal.pressSequentially("i");
  await expect(ui.getByRole("option", { name: /login-spec\.md/ })).toBeVisible();
  await goal.press("Enter");
  await expect(goal).toHaveValue(
    `Check visual appearance of the main pages of ${demo.url}/ using @login-spec.md `,
  );
  await expect(ui.getByTestId("mention-chip")).toContainText("@login-spec.md");

  // Goals longer than the old 4000-character limit are accepted.
  const long = `${await goal.inputValue()}\n${"Also check that every heading is readable. ".repeat(200)}`;
  expect(long.length).toBeGreaterThan(8000);
  await goal.fill(long);
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("start-error")).toHaveCount(0);
  await expect(ui.getByTestId("message-attachments")).toContainText("screen.png");
  await expect(ui.getByTestId("message-attachments")).toContainText("pasted.png");
  await expect(ui.getByTestId("message-attachments")).toContainText("@login-spec.md");
  // The pages sit behind a sign-in; the agent asks for a test account in the chat.
  await signIn(ui);
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  await expect(ui.getByTestId("attachment-chip")).toHaveCount(0);

  // The first message the model got carries the goal, both images and the document's text.
  const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
  const rows = db.prepare("SELECT payload FROM run_events WHERE type = 'transcript' ORDER BY seq").all() as {
    payload: string;
  }[];
  db.close();
  const first = (JSON.parse(rows[0]!.payload) as { messages: Record<string, unknown>[] }).messages[0] as {
    content: string;
    attachments: { kind: string; name: string; data?: string; text?: string }[];
  };
  expect(first.content).toBe(long.trim());
  expect(first.attachments.map((a) => [a.kind, a.name])).toEqual([
    ["image", "screen.png"],
    ["image", "pasted.png"],
    ["text", "login-spec.md (v1)"],
  ]);
  expect(first.attachments[0]!.data).toBe(PNG);
  expect(first.attachments[2]!.text).toContain("Five wrong passwords lock the account");
});
