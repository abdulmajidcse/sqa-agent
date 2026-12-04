import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { createProject, signIn } from "./helpers";

// The tests share one app and build on each other's chats.
test.describe.configure({ mode: "serial" });

let app: ElectronApplication;
let ui: Page;
let demo: RunningDemo;
let dataDir: string;
let files: string;
let exportDir: string;

test.beforeAll(async () => {
  demo = await startDemoTarget({ otp: true });
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-chat-"));
  // A stand-in home folder for `@` file search.
  files = join(dataDir, "home");
  mkdirSync(join(files, "Documents", "specs"), { recursive: true });
  mkdirSync(join(files, "node_modules", "pkg"), { recursive: true });
  writeFileSync(
    join(files, "Documents", "specs", "checkout-rules.md"),
    "# Checkout\nOrders over 100 ship free.\n",
  );
  writeFileSync(join(files, "node_modules", "pkg", "checkout-rules.md"), "ignored\n");
  exportDir = join(dataDir, "exports");
  mkdirSync(exportDir);
  app = await electron.launch({
    args: [join(import.meta.dirname, "..")],
    env: {
      ...process.env,
      SQA_DATA_DIR: dataDir,
      SQA_ENABLE_MOCK: "1",
      ELECTRON_RENDERER_URL: "",
      SQA_E2E_NO_SHELL: "1",
      SQA_E2E_FILE_ROOT: files,
      SQA_E2E_EXPORT_DIR: exportDir,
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

const events = (type: string) => {
  const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
  const rows = db.prepare("SELECT run_id, payload FROM run_events WHERE type = ? ORDER BY seq").all(type) as {
    run_id: string;
    payload: string;
  }[];
  db.close();
  return rows;
};

test("chat: Enter sends, a one-time code typed in chat signs in, the report is handed over in the chat", async () => {
  await createProject(ui);
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();

  // Shift+Enter is a new line; Enter sends.
  const goal = ui.getByLabel("Goal");
  await goal.fill(`Test the complete login flow of ${demo.url}/`);
  await goal.press("Shift+Enter");
  await goal.pressSequentially("and give me a report.");
  await expect(goal).toHaveValue(`Test the complete login flow of ${demo.url}/\nand give me a report.`);
  await goal.press("Enter");

  // The site came from the message; the agent asks for a test account in the chat.
  await expect(ui.getByTestId("project-site")).toContainText(new URL(demo.url).host);
  await signIn(ui);

  // The agent asks for the code; instead of taking over the browser, the user pastes it into the chat.
  await expect(ui.getByTestId("user-input-prompt")).toContainText("verification code", { timeout: 60_000 });
  await expect(goal).toHaveAttribute("placeholder", /one-time code/);
  const code = demo.state.lastOtp.get("qa.user@example.test")!;
  await goal.fill(code);
  await goal.press("Enter");
  // Control goes back to the agent, and the chat shows the code masked.
  await expect(ui.getByTestId("user-input-prompt")).toBeHidden();
  await expect(ui.getByText("••••••", { exact: true })).toBeVisible();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  await expect(ui.getByTestId("cases").locator(".case-row")).toHaveCount(4);
  await expect(ui.getByTestId("cases")).not.toContainText("BLOCKED");

  // The report comes back in the chat, downloadable as PDF, Word and Markdown.
  const card = ui.getByTestId("chat-report");
  await expect(card).toBeVisible();
  await expect(card).toContainText("4 pass");
  for (const [button, ext, magic] of [
    ["PDF", "pdf", "%PDF-"],
    ["Word", "docx", "PK"],
    ["Markdown", "md", "# "],
  ] as const) {
    await card.getByRole("button", { name: button, exact: true }).click();
    await expect
      .poll(() => readdirSync(exportDir).some((f) => f.endsWith(`.${ext}`)), { timeout: 30_000 })
      .toBe(true);
    const f = readdirSync(exportDir).find((x) => x.endsWith(`.${ext}`))!;
    expect(readFileSync(join(exportDir, f)).subarray(0, magic.length).toString()).toBe(magic);
  }
  await expect(ui.getByText("Could not save the report")).toHaveCount(0);

  // The code never reached storage.
  const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
  const dump = JSON.stringify(db.prepare("SELECT payload FROM run_events").all());
  db.close();
  expect(dump).not.toContain(code);
});

test("chat: a follow-up continues the same chat with earlier files; @ finds files on disk", async () => {
  const runsBefore = events("run_started").length;
  // `@` lists files from the home folder (skipping node_modules); picking one attaches it.
  const goal = ui.getByLabel("Goal");
  await goal.fill("Now do QA based on @checkout");
  await goal.press("End");
  await goal.pressSequentially("-r");
  const option = ui.getByRole("option", { name: /checkout-rules\.md/ });
  await expect(option).toHaveCount(1);
  await expect(option).toContainText(join("Documents", "specs", "checkout-rules.md"));
  await goal.press("Enter");
  await expect(goal).toHaveValue("Now do QA based on @checkout-rules.md ");
  await expect(ui.getByTestId("attachment-chip")).toContainText("checkout-rules.md");
  await goal.press("Enter");

  // Same chat, same run: the earlier conversation stays above the follow-up.
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  const bubbles = ui.getByTestId("user-message");
  await expect(
    bubbles.filter({ hasText: /^Test the complete login flow of \S+\s+and give me a report\.$/ }),
  ).toHaveCount(1);
  await expect(bubbles.filter({ hasText: /^Now do QA based on @checkout-rules\.md$/ })).toHaveCount(1);
  expect(events("run_started").length).toBe(runsBefore);
  const continued = events("run_continued");
  expect(continued.length).toBe(1);
  expect(JSON.parse(continued[0]!.payload).files).toEqual(["checkout-rules.md"]);
  await expect(ui.getByTestId("cases").locator(".case-row")).toHaveCount(5);
  // The follow-up's summary names the file it used (its second tab is checked in the integration journey).
  await expect(ui.getByText(/Follow-up 1: Now do QA based on @checkout-rules\.md/).last()).toBeVisible();

  // The transcript the model got has the file text in the follow-up message.
  const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
  const transcript = db
    .prepare("SELECT payload FROM run_events WHERE type = 'transcript' ORDER BY seq")
    .all()
    .flatMap((r) => (JSON.parse((r as { payload: string }).payload) as { messages: unknown[] }).messages) as {
    role: string;
    content?: string;
    attachments?: { name: string; text?: string }[];
  }[];
  db.close();
  const fu = transcript.find((m) => m.role === "user" && m.content?.startsWith("The user sent a follow-up"));
  expect(fu?.attachments?.[0]?.text).toContain("Orders over 100 ship free.");
});

test("chats: a new chat runs beside a running one; history reopens with its conversation", async () => {
  const goal = ui.getByLabel("Goal");

  // Start a long chat (login: it will wait for the code), then open a new chat and start another.
  await ui.getByTestId("new-chat").click();
  await goal.fill("Test the complete login flow again.");
  await goal.press("Enter");
  // Sign-in details are per chat; each new chat asks again.
  await signIn(ui);
  await expect(ui.getByTestId("user-input-prompt")).toBeVisible({ timeout: 60_000 });

  await ui.getByTestId("new-chat").click();
  await expect(ui.getByText("What can I do for you?")).toBeVisible();
  await goal.fill("Smoke-test the main pages and report any console errors.");
  await goal.press("Enter");
  await expect(ui.getByTestId("running-chats")).toHaveText("2 chats running");
  // This chat signs in too and asks for its own code; the answer goes to this chat only.
  await signIn(ui);
  await expect(ui.getByTestId("user-input-prompt")).toContainText("verification code", { timeout: 60_000 });
  await goal.fill(demo.state.lastOtp.get("qa.user@example.test")!);
  await goal.press("Enter");
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });

  // The waiting chat is still there in the sidebar, live; reopening it shows its prompt.
  const live = ui.locator('[data-testid="chat-item"][data-live]');
  await expect(live).toHaveCount(1);
  await live.click();
  await expect(ui.getByTestId("user-input-prompt")).toBeVisible();
  await ui.getByRole("button", { name: "Cancel run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("CANCELLED", { timeout: 60_000 });

  // The first chat reopens from history with its whole conversation and its report card.
  await ui
    .locator('[data-testid="chat-item"]', {
      hasText: /Test the complete login flow of \S+\s+and give me a report/,
    })
    .click();
  await expect(
    ui.getByTestId("user-message").filter({ hasText: /^Now do QA based on @checkout-rules\.md$/ }),
  ).toHaveCount(1);
  await expect(ui.getByTestId("chat-report").first()).toBeVisible();
});
