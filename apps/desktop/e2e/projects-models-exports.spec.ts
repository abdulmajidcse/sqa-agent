import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { chooseMode } from "./helpers";

let app: ElectronApplication;
let ui: Page;
let demo: RunningDemo;
let dataDir: string;
let exportDir: string;
let workspace: string;
let models: Server;
let modelsUrl: string;
const seenAuth: string[] = [];

const FAKE_KEY = "sk-e2e-models-NOT-A-REAL-KEY-0123456789";

test.beforeAll(async () => {
  demo = await startDemoTarget({ otp: false });
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-proj-"));
  exportDir = join(dataDir, "exports");
  mkdirSync(exportDir);
  workspace = join(dataDir, "workspace");
  mkdirSync(workspace);
  // A local OpenAI-style models endpoint, so the picker lists a provider's real answer without the network. It lists
  // one model twice, as some gateways do; that once blanked the window (Mantine throws on duplicate options).
  models = createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ""));
    if (req.url !== "/v1/models") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "local-large" }, { id: "local-small" }, { id: "local-large" }] }));
  });
  await new Promise<void>((r) => models.listen(0, "127.0.0.1", r));
  const addr = models.address() as { port: number };
  modelsUrl = `http://127.0.0.1:${addr.port}/v1`;
  app = await electron.launch({
    // A fake microphone (a tone) for the dictation test, so no real device or prompt is involved.
    args: [
      join(import.meta.dirname, ".."),
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
    env: {
      ...process.env,
      SQA_DATA_DIR: dataDir,
      SQA_ENABLE_MOCK: "1",
      ELECTRON_RENDERER_URL: "",
      SQA_E2E_NO_SHELL: "1",
      // Stands in for the native save dialog.
      SQA_E2E_EXPORT_DIR: exportDir,
      // Stand in for the folder dialog, and for the home folder commands start in.
      SQA_E2E_WORKSPACE_DIR: workspace,
      SQA_WORKSPACE_DIR: join(dataDir, "home-stand-in"),
      // The demo's results page stands in for the search engine.
      SQA_SEARCH_URL: `${demo.url}/search?q={q}`,
    },
  });
  ui = await app.firstWindow();
  await ui.waitForLoadState("domcontentloaded");
});

test.afterAll(async () => {
  await app?.close();
  await demo?.close();
  await new Promise((r) => models?.close(r));
  rmSync(dataDir, { recursive: true, force: true });
});

const invoke = (channel: string, payload?: unknown) =>
  ui.evaluate(
    ([c, p]) =>
      (window as unknown as { sqa: { invoke(c: string, p?: unknown): Promise<unknown> } }).sqa.invoke(c, p),
    [channel, payload] as const,
  );

test("model picker: lists the provider's models, accepts a typed name, and edits keep the stored key", async () => {
  await ui.getByRole("button", { name: "Settings" }).click();
  const dialog = ui.getByRole("dialog", { name: "Settings" });
  await dialog.getByText("OpenRouter", { exact: true }).click();
  await dialog.getByLabel("Display name").fill("Local gateway");
  await dialog.getByLabel("Base URL").fill(modelsUrl);
  await dialog.getByLabel("API key").fill(FAKE_KEY);
  await dialog.getByRole("button", { name: "Reload models" }).click();
  await expect(dialog.getByTestId("model-source")).toContainText("2 models from the provider");

  const picker = dialog.getByTestId("model-picker");
  await picker.fill("");
  await picker.click();
  await expect(ui.getByRole("option", { name: "local-large" })).toBeVisible();
  await ui.getByRole("option", { name: "local-small" }).click();
  await expect(picker).toHaveValue("local-small");

  // A name the provider doesn't list is accepted as typed.
  await picker.fill("my-private-model-7");
  await expect(dialog.getByTestId("model-source")).toContainText("isn't in the list");
  // Close the suggestions so they don't cover the buttons.
  await picker.blur();
  await dialog.getByRole("button", { name: "Save provider" }).click();
  await expect(dialog.getByText(/my-private-model-7/).first()).toBeVisible();
  let saved = (
    (await invoke("providers:list")) as { displayName: string; model: string; apiKeyRef: string }[]
  ).find((p) => p.displayName === "Local gateway")!;
  expect(saved.model).toBe("my-private-model-7");
  expect(saved.apiKeyRef).toBeTruthy();

  // Editing loads the list with the stored key (the renderer never sees it) and keeps it when no new key is typed.
  seenAuth.length = 0;
  await dialog.getByRole("button", { name: "Edit Local gateway" }).click();
  await dialog.getByRole("button", { name: "Reload models" }).click();
  await expect(dialog.getByTestId("model-source")).toContainText("2 models from the provider");
  expect(seenAuth).toContain(`Bearer ${FAKE_KEY}`);
  await picker.fill("local-large");
  await picker.blur();
  await dialog.getByRole("button", { name: "Save provider" }).click();
  await expect(dialog.getByText(/local-large/).first()).toBeVisible();
  const list = (await invoke("providers:list")) as {
    displayName: string;
    model: string;
    apiKeyRef: string;
  }[];
  expect(list.filter((p) => p.displayName === "Local gateway")).toHaveLength(1);
  saved = list.find((p) => p.displayName === "Local gateway")!;
  expect(saved.model).toBe("local-large");
  expect(saved.apiKeyRef).toBeTruthy();
  expect(JSON.stringify(list)).not.toContain(FAKE_KEY);
  // Only the supported providers are offered; the test-only mock is never one of them.
  for (const label of ["Anthropic", "OpenAI", "OpenRouter", "OmniRoute"])
    await expect(dialog.getByText(label, { exact: true }).first()).toBeVisible();
  // Providers are named by vendor only; how the app connects is not shown.
  await expect(dialog.getByText(/langchain/i)).toHaveCount(0);
  await expect(dialog.getByText("Self-hosted OpenAI-compatible")).toHaveCount(0);
  expect(((await invoke("providers:presets")) as { type: string }[]).some((p) => p.type === "mock")).toBe(
    false,
  );
  await ui.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The composer's model menu lists the saved provider's models and can switch to another one for the next run.
  await ui.getByTestId("model-menu").click();
  await expect(ui.getByRole("option", { name: /local-small/ })).toBeVisible();
  await ui.getByRole("option", { name: /local-small/ }).click();
  await expect(ui.getByTestId("model-menu")).toContainText("local-small");
  // A typed name is accepted too.
  await ui.getByTestId("model-menu").click();
  await ui.getByLabel("Search models").fill("typed-model-9");
  await ui
    .getByRole("option", { name: /Use “typed-model-9”/ })
    .first()
    .click();
  await expect(ui.getByTestId("model-menu")).toContainText("typed-model-9");
  // Picking in the composer doesn't change the provider's saved model.
  const after = (await invoke("providers:list")) as { displayName: string; model: string }[];
  expect(after.find((p) => p.displayName === "Local gateway")!.model).toBe("local-large");
});

test("projects: created with only a name; the site comes from the chat and the mode from the composer", async () => {
  await ui.getByTestId("new-project").click();
  const create = ui.getByRole("dialog", { name: "New project" });
  await create.getByLabel("Name", { exact: true }).fill("Name only");
  // Only a name: no target, environment, mode or account fields.
  await expect(create.getByRole("textbox")).toHaveCount(1);
  await expect(create.getByLabel("Target URL")).toHaveCount(0);
  await create.getByRole("button", { name: "Create project" }).click();
  await expect(create).toBeHidden();
  await expect(ui.getByTestId("project-site")).toContainText("No site yet");
  await expect(ui.getByLabel("Goal")).toBeEnabled();

  // Without an address in the message or the browser, the message is a general chat: answered, no site set.
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();
  await ui.getByLabel("Goal").fill("Check visual appearance of the help pages.");
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 60_000 });
  await expect(ui.getByTestId("assistant-message").last()).toContainText("You said:");
  await expect(ui.getByTestId("project-site")).toContainText("No site yet");
  await ui.getByTestId("new-chat").click();

  // Renaming keeps the project; the mode menu cycles with Shift+Tab and is remembered.
  await ui.getByTestId("edit-project").click();
  const edit = ui.getByRole("dialog", { name: "Edit project" });
  await expect(edit.getByLabel("Name", { exact: true })).toHaveValue("Name only");
  await edit.getByLabel("Name", { exact: true }).fill("Help pages");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toBeHidden();
  const projects = (await invoke("projects:list")) as { id: string; name: string }[];
  expect(projects.map((p) => p.name)).toEqual(["Help pages"]);

  await expect(ui.getByTestId("mode-menu")).toHaveText("Auto");
  await ui.getByLabel("Goal").focus();
  await ui.keyboard.press("Shift+Tab");
  await expect(ui.getByTestId("mode-menu")).toHaveText("Accept changes");
  await chooseMode(ui, "Read-only");

  // The agents menu picks one agent or the QA team for this chat only (not remembered app-wide).
  await expect(ui.getByTestId("agents-menu")).toHaveText("One agent");
  await ui.getByTestId("agents-menu").click();
  await ui.getByRole("menuitem", { name: /QA team/ }).click();
  await expect(ui.getByTestId("agents-menu")).toHaveText("QA team");
  expect(await ui.evaluate(() => localStorage.getItem("sqa.agents"))).toBeNull();
  await ui.getByTestId("agents-menu").click();
  await ui.getByRole("menuitem", { name: /One agent/ }).click();
  await expect(ui.getByTestId("agents-menu")).toHaveText("One agent");
});

test("reports: a finished run downloads as PDF, Word and Markdown", async () => {
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();
  await ui.getByLabel("Goal").fill(`Check visual appearance of the help pages at ${demo.url}/help`);
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  // The project's site now comes from the message.
  await expect(ui.getByTestId("project-site")).toContainText(new URL(demo.url).host);

  const expectFile = async (ext: string) => {
    await expect
      .poll(() => readdirSync(exportDir).find((f) => f.endsWith(`.${ext}`)) ?? null, { timeout: 30_000 })
      .not.toBeNull();
    return readFileSync(join(exportDir, readdirSync(exportDir).find((f) => f.endsWith(`.${ext}`))!));
  };
  for (const [item, ext] of [
    ["PDF", "pdf"],
    ["Word (.docx)", "docx"],
    ["Markdown", "md"],
  ] as const) {
    await ui.getByTestId("report-menu").click();
    await ui.getByRole("menuitem", { name: item }).click();
    await expect(ui.getByText("Report saved").last()).toBeVisible();
    const file = await expectFile(ext);
    if (ext === "pdf") expect(file.subarray(0, 5).toString()).toBe("%PDF-");
    if (ext === "docx") expect(file.subarray(0, 2).toString()).toBe("PK");
    if (ext === "md") {
      const md = file.toString("utf8");
      expect(md.startsWith("# ")).toBe(true);
      expect(md).toContain("## Test results");
      expect(md).toContain("**Expected:**");
      expect(md).not.toMatch(/run_[0-9a-f]{20}|case_[0-9a-f]{20}|Mock|tokens/);
    }
  }
  expect(readdirSync(exportDir).every((f) => f.startsWith("sqa-report-"))).toBe(true);
  await expect(ui.getByText("Could not save the report")).toHaveCount(0);
});

test("projects: deleting removes the project with its runs, evidence and reports", async () => {
  const projectId = ((await invoke("projects:list")) as { id: string }[])[0]!.id;
  const runIds = ((await invoke("runs:list", { projectId })) as { id: string }[]).map((r) => r.id);
  expect(runIds.length).toBeGreaterThan(0);
  // Test runs have reports; a general chat in the project has none.
  expect(runIds.some((id) => existsSync(join(dataDir, "reports", id)))).toBe(true);

  await ui.getByTestId("edit-project").click();
  const edit = ui.getByRole("dialog", { name: "Edit project" });
  await edit.getByRole("button", { name: "Delete project…" }).click();
  // Keeping it first changes nothing.
  await edit.getByRole("button", { name: "Keep project" }).click();
  await expect(edit.getByLabel("Name", { exact: true })).toHaveValue("Help pages");
  await edit.getByRole("button", { name: "Delete project…" }).click();
  await edit.getByRole("button", { name: "Delete project" }).click();
  await expect(edit).toBeHidden();

  expect(await invoke("projects:list")).toEqual([]);
  // Its chats leave the sidebar with it; the no-project space is on screen and has none.
  await expect(ui.getByTestId("no-project")).toHaveAttribute("data-active", "true");
  await expect(ui.getByTestId("chat-item")).toHaveCount(0);
  await expect(ui.getByText("No chats yet.")).toBeVisible();
  for (const runId of runIds) await expect(invoke("runs:chat", { runId })).rejects.toThrow(/unknown run/);
  for (const id of runIds)
    for (const dir of ["runs", "evidence", "reports"]) expect(existsSync(join(dataDir, dir, id))).toBe(false);
  // Exports the user saved elsewhere are theirs; deleting the project leaves them.
  expect(readdirSync(exportDir)).toHaveLength(3);
});

test("no project: the browser works like a normal browser, and chats run without creating a project", async () => {
  expect(await invoke("projects:list")).toEqual([]);
  // Browsing needs no project and no chat; the browser is opened from the title bar.
  if (!(await ui.getByLabel("Address").count()))
    await ui.getByRole("button", { name: "Show browser" }).click();
  const bar = ui.getByLabel("Address");
  await bar.click();
  await bar.fill(`${demo.url}/help`);
  await bar.press("Enter");
  await expect(bar).toHaveValue(`${demo.url}/help`);
  await expect(ui.getByTestId("browser-tab")).toHaveCount(1);
  await ui.getByRole("button", { name: "New tab" }).click();
  await expect(ui.getByTestId("browser-tab")).toHaveCount(2);
  await ui
    .getByTestId("browser-tab")
    .nth(1)
    .getByRole("button", { name: /^Close/ })
    .click();
  await expect(ui.getByTestId("browser-tab")).toHaveCount(1);

  // A chat starts without a project, lists under "No project", and reopens.
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();
  await ui.getByLabel("Goal").fill(`Check visual appearance of the help pages at ${demo.url}/help`);
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });
  expect(await invoke("projects:list")).toEqual([]);
  await expect(ui.getByTestId("chat-item")).toHaveCount(1);
  await ui.getByTestId("new-chat").click();
  await ui.getByTestId("chat-item").click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED");
  await expect(ui.getByText("Could not open the chat")).toHaveCount(0);
});

test("general chat: answers without a site, runs a command in the chosen folder and searches the web", async () => {
  writeFileSync(join(workspace, "todo.txt"), "ship the release\n");
  await ui.getByTestId("new-chat").click();
  if (await ui.getByLabel("Address").count()) await ui.getByRole("button", { name: "Hide browser" }).click();
  // Commands start in the chosen folder.
  await ui.getByTestId("workspace-menu").click();
  await ui.getByRole("menuitem", { name: "Choose folder…" }).click();
  await expect(ui.getByTestId("workspace-menu")).toHaveText("workspace");
  await chooseMode(ui, "Auto");
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();
  await ui.getByLabel("Goal").fill("What is left to do? Run `cat todo.txt` and tell me.");
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 60_000 });
  // The command ran without asking (Auto), and its output is in the answer; no test report for a chat.
  await expect(ui.getByTestId("feed-tool").filter({ hasText: "Ran" })).toContainText("cat todo.txt");
  await expect(ui.getByText("ship the release").last()).toBeVisible();
  await expect(ui.getByTestId("chat-report")).toHaveCount(0);
  // A chat that only talks never opens the browser.
  await expect(ui.getByLabel("Address")).toHaveCount(0);

  // A follow-up in the same chat searches the web and links the results.
  await ui.getByLabel("Goal").fill("Now search the web for help pages.");
  await ui.getByLabel("Goal").press("Enter");
  await expect(ui.getByTestId("feed-tool").filter({ hasText: "Searched the web" })).toBeVisible({
    timeout: 60_000,
  });
  await expect(ui.getByRole("link", { name: "Help pages for help pages" })).toBeVisible({ timeout: 60_000 });
  await expect(ui.getByText("Sponsored")).toHaveCount(0);
});

test("models: a pick in a chat applies to that chat only; new chats start from the default model", async () => {
  // The chats' run records, across every project (earlier tests may have left one selected).
  const allRuns = async () => {
    const ids = ["prj_default", ...((await invoke("projects:list")) as { id: string }[]).map((p) => p.id)];
    const runs = await Promise.all(ids.map((projectId) => invoke("runs:list", { projectId })));
    return (runs.flat() as { id: string; providerLabel: string; startedAt: string }[]).sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt),
    );
  };
  const label = async (runId: string) => (await allRuns()).find((r) => r.id === runId)?.providerLabel;
  const latest = async () => (await allRuns())[0]!.id;
  await ui.getByTestId("new-chat").click();
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();
  const defaultModel = (await ui.getByTestId("model-menu").textContent())!.trim();
  await ui.getByLabel("Goal").fill("Hi");
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 60_000 });
  const first = await latest();

  // Change the model inside this chat and send a follow-up: only this chat uses it.
  await ui.getByTestId("model-menu").click();
  await ui.getByLabel("Search models").fill("chat-only-model");
  await ui
    .getByRole("option", { name: /Use “chat-only-model”/ })
    .first()
    .click();
  await expect(ui.getByTestId("model-menu")).toContainText("chat-only-model");

  // A new chat starts from the default model, not the other chat's pick.
  await ui.getByTestId("new-chat").click();
  await expect(ui.getByTestId("model-menu")).toHaveText(defaultModel);
  // The agents pick is per chat too: QA team in the new chat leaves the first chat on one agent.
  await ui.getByTestId("agents-menu").click();
  await ui.getByRole("menuitem", { name: /QA team/ }).click();
  await expect(ui.getByTestId("agents-menu")).toHaveText("QA team");
  // Going back to the first chat shows its own model and agents again.
  await ui.getByTestId("chat-item").filter({ hasText: /^Hi/ }).first().click();
  await expect(ui.getByTestId("model-menu")).toContainText("chat-only-model");
  await expect(ui.getByTestId("agents-menu")).toHaveText("One agent");
  // Back to a new chat: the unsent pick for it is kept until it starts.
  await ui.getByTestId("new-chat").click();
  await expect(ui.getByTestId("agents-menu")).toHaveText("QA team");
  await ui.getByTestId("agents-menu").click();
  await ui.getByRole("menuitem", { name: /One agent/ }).click();
  // Picking a model doesn't change the chat's record until it runs with it.
  expect(await label(first)).toContain("mock-sqa-1");
});

test("general chat: a one-word greeting is answered without QA steps, and the chat can be deleted", async () => {
  await ui.getByTestId("new-chat").click();
  await ui.getByLabel("Goal").fill("Hi");
  await expect(ui.getByRole("button", { name: "Start run" })).toBeEnabled();
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 60_000 });
  await expect(ui.getByTestId("assistant-message").last()).toBeVisible();
  // A conversation, not a test run: no report card, no report line.
  await expect(ui.getByTestId("chat-report")).toHaveCount(0);
  await expect(ui.getByText("Report written (HTML, JSON, JUnit)")).toHaveCount(0);

  const row = ui.locator(".chat-row").filter({ hasText: /^Hi/ }).first();
  const before = await ui.getByTestId("chat-item").count();
  await row.hover();
  await row.getByTestId("chat-delete").click();
  await ui.getByTestId("chat-delete-confirm").click();
  await expect(ui.getByTestId("chat-item")).toHaveCount(before - 1);
});

test("dictation: the mic records, the chosen provider transcribes, and the text lands in the message", async () => {
  await ui.getByTestId("new-chat").click();
  await ui.getByLabel("Goal").fill("Please");
  // The menu lists providers that can transcribe and the language.
  await ui.getByTestId("dictation-menu").click();
  await expect(ui.getByRole("menuitem", { name: /Deterministic mock/ })).toBeVisible();
  await ui.getByRole("menuitem", { name: "English" }).click();
  // Chromium's fake microphone (launch switches) stands in for a real one; the mock transcribes.
  await ui.getByTestId("dictate").click();
  await expect(ui.getByRole("button", { name: "Stop dictation" })).toBeVisible();
  await expect(ui.getByTestId("dictation-timer")).toHaveText("0:01", { timeout: 5000 });
  await ui.getByRole("button", { name: "Stop dictation" }).click();
  await expect(ui.getByLabel("Goal")).toHaveValue("Please Check the login page", { timeout: 15_000 });
  await expect(ui.getByRole("button", { name: "Dictate" })).toBeEnabled();
});
