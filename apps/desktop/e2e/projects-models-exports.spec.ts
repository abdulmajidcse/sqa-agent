import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";

let app: ElectronApplication;
let ui: Page;
let demo: RunningDemo;
let dataDir: string;
let exportDir: string;
let models: Server;
let modelsUrl: string;
const seenAuth: string[] = [];

const FAKE_KEY = "sk-e2e-models-NOT-A-REAL-KEY-0123456789";

test.beforeAll(async () => {
  demo = await startDemoTarget({ otp: false });
  dataDir = mkdtempSync(join(tmpdir(), "sqa-e2e-proj-"));
  exportDir = join(dataDir, "exports");
  mkdirSync(exportDir);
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
    args: [join(import.meta.dirname, "..")],
    env: {
      ...process.env,
      SQA_DATA_DIR: dataDir,
      SQA_ENABLE_MOCK: "1",
      ELECTRON_RENDERER_URL: "",
      SQA_E2E_NO_SHELL: "1",
      // Stands in for the native save dialog.
      SQA_E2E_EXPORT_DIR: exportDir,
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
  // Only the three supported providers are offered; the test-only mock is never one of them.
  for (const label of ["Anthropic", "OpenAI", "OpenRouter"])
    await expect(dialog.getByText(label, { exact: true }).first()).toBeVisible();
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

test("projects: created with only a name, then edited to add a target and choose the allowed actions", async () => {
  await ui.getByTestId("new-project").click();
  const create = ui.getByRole("dialog", { name: "New project" });
  await create.getByLabel("Name", { exact: true }).fill("Name only");
  // No environment or test account fields to fill without a host.
  await expect(create.getByRole("radiogroup", { name: "Environment" })).toHaveCount(0);
  await expect(create.getByLabel("Test account username (optional)")).toBeDisabled();
  await create.getByRole("button", { name: "Create project" }).click();
  await expect(create).toBeHidden();
  await expect(ui.getByTestId("no-target")).toBeVisible();
  await expect(ui.getByRole("button", { name: "Start run" })).toBeDisabled();
  await expect(ui.getByLabel("Goal")).toHaveAttribute("placeholder", "Add a target URL to the project first");

  await ui.getByTestId("no-target").getByRole("button", { name: "Add target URL" }).click();
  const edit = ui.getByRole("dialog", { name: "Edit project" });
  await expect(edit.getByLabel("Name", { exact: true })).toHaveValue("Name only");
  await edit.getByLabel("Name", { exact: true }).fill("Help pages");
  await edit.getByLabel("Target URL").fill(`${demo.url}/help`);
  await edit.locator("label", { hasText: "Read-only" }).click();
  await expect(edit.getByTestId("mode-help")).toContainText(
    "Creating, changing, uploading and deleting are blocked",
  );
  await edit.getByRole("button", { name: "Save project" }).click();
  await expect(edit).toBeHidden();

  await expect(ui.getByTestId("no-target")).toHaveCount(0);
  await expect(ui.getByTestId("action-mode")).toHaveText("Read-only");
  await expect(ui.getByText(`${demo.url}/help`, { exact: true })).toBeVisible();
  const projects = (await invoke("projects:list")) as { id: string; name: string }[];
  expect(projects.map((p) => p.name)).toEqual(["Help pages"]);
  const envs = (await invoke("projects:environments", { projectId: projects[0]!.id })) as {
    baseUrl: string;
    actionMode: string;
    allowedDomains: string[];
  }[];
  expect(envs).toHaveLength(1);
  expect(envs[0]!.actionMode).toBe("read_only");
  expect(envs[0]!.allowedDomains).toContain(new URL(demo.url).hostname);

  // Switching back to Automatic is saved too.
  await ui.getByTestId("edit-project").click();
  await edit.locator("label", { hasText: "Automatic" }).click();
  await edit.getByRole("button", { name: "Save project" }).click();
  await expect(ui.getByTestId("action-mode")).toHaveText("Automatic");
  await ui.getByTestId("edit-project").click();
  await edit.locator("label", { hasText: "Read-only" }).click();
  await edit.getByRole("button", { name: "Save project" }).click();
  await expect(ui.getByTestId("action-mode")).toHaveText("Read-only");
});

test("reports: a finished run downloads as PDF, Word and Markdown", async () => {
  await ui.getByTestId("model-menu").click();
  await ui.getByRole("option", { name: /mock-sqa-1/ }).click();
  await ui.getByLabel("Goal").fill("Check visual appearance of the help pages.");
  await ui.getByRole("button", { name: "Start run" }).click();
  await expect(ui.getByTestId("agent-state")).toHaveText("COMPLETED", { timeout: 120_000 });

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
      expect(md).toContain("Executive summary");
      expect(md).toContain("**Allowed actions:** Read-only (chosen by the user)");
    }
  }
  expect(readdirSync(exportDir).every((f) => f.startsWith("sqa-report-"))).toBe(true);
  await expect(ui.getByText("Could not save the report")).toHaveCount(0);
});

test("projects: deleting removes the project with its runs, evidence and reports", async () => {
  const projectId = ((await invoke("projects:list")) as { id: string }[])[0]!.id;
  const runIds = ((await invoke("runs:list", { projectId })) as { id: string }[]).map((r) => r.id);
  expect(runIds.length).toBeGreaterThan(0);
  for (const id of runIds) expect(existsSync(join(dataDir, "reports", id))).toBe(true);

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
  await expect(ui.getByRole("button", { name: "Create your first project" })).toBeVisible();
  for (const id of runIds)
    for (const dir of ["runs", "evidence", "reports"]) expect(existsSync(join(dataDir, dir, id))).toBe(false);
  // Exports the user saved elsewhere are theirs; deleting the project leaves them.
  expect(readdirSync(exportDir)).toHaveLength(3);
});
