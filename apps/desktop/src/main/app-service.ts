import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import {
  type AgentRuntime,
  type AgentSetup,
  type ApprovalDecision,
  createRun,
  type HumanInterface,
  loadRecoveryState,
  type RunUpdate,
  reportInput,
  roleLabel,
  type TeamRole,
} from "@sqa/agent-core";
import type { BrowserSession } from "@sqa/browser-runtime";
import { VisualBaselines } from "@sqa/evidence-service";
import { analyzeFile, sniff } from "@sqa/file-analysis";
import { FixtureManager } from "@sqa/fixture-manager";
import { extractDocument, KnowledgeService } from "@sqa/knowledge-service";
import {
  audioFormat,
  canTranscribe,
  createProvider,
  listModels,
  PROVIDER_PRESETS,
  ProviderConfig,
  SYSTEM_PROMPT,
  transcribe,
  transcriptionModel,
} from "@sqa/model-gateway";
import { briefTarget, hostAllowed, isProductionLike, repoint } from "@sqa/policy-engine";
import { buildReportModel, renderDocx, renderHtml, renderMarkdown, reportTitle } from "@sqa/report-engine";
import {
  type ActionMode,
  ATTACHMENT_IMAGE_TYPES,
  type Attachment,
  createLogger,
  type EnvironmentKind,
  type Logger,
  newId,
  Redactor,
  type ScopeProfile,
  sha256,
} from "@sqa/shared";
import {
  appliedMigrations,
  type Cipher,
  type CredentialStore,
  createRepositories,
  DEFAULT_PROJECT_ID,
  EncryptedFileCredentialStore,
  EnvCredentialStore,
  LayeredCredentialStore,
  openStorage,
  type Repositories,
  type Storage,
} from "@sqa/storage";
import { type BaseWindow, BrowserWindow, session as electronSession, Notification } from "electron";
import { type EventChannel, NO_PROJECT_ID } from "../shared/channels";
import { type Attention, attentionNotice } from "./attention";
import { ElectronBrowserHost } from "./electron-host";
import { UserBrowser } from "./user-browser";

/** Address of a general chat's environment: no target site, so its browser may visit any site. */
const GENERAL_URL = "about:blank";

// The renderer names the no-project space without importing storage; the two ids must agree.
const _sameNoProjectId: typeof DEFAULT_PROJECT_ID = NO_PROJECT_ID;
void _sameNoProjectId;

interface VisualInline {
  name: string;
  path: string;
  viewport: string;
  outcome: string;
  diffRatio: number;
  baselineKey?: string;
  screenshotEvidenceId?: string;
  diffEvidenceId?: string | null;
}

/** Failure reason of a run the app stopped in the middle of; such runs can be resumed or discarded. */
const INTERRUPTED = "interrupted: resumable";
/** Tests (e2e, local development) set this to get the deterministic mock provider; users never see it. */
const MOCK_ENABLED = !!process.env.SQA_ENABLE_MOCK;
/** The largest image the Anthropic API accepts. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENT_CHARS = 200_000;
/** Largest file `@` mentions read from disk. */
const MAX_MENTION_FILE_BYTES = 25 * 1024 * 1024;
/** Chats that may run at the same time. Each has its own browser view and model requests. */
const MAX_ACTIVE_RUNS = 4;
/** Folders `@` file search never walks into: dependencies, build output, caches and OS internals. */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "Library",
  "AppData",
  "Applications",
  ".Trash",
  "Pictures/Photos Library.photoslibrary",
]);
/** Files `@` can mention: the formats attachments read. */
const MENTIONABLE = /\.(md|markdown|txt|pdf|docx|html?|csv|json|xlsx|png|jpe?g|gif|webp|ya?ml|feature|log)$/i;
/** Electron safeStorage (Keychain / DPAPI / libsecret) as the credential cipher. */
export function safeStorageCipher(ss: Electron.SafeStorage): Cipher {
  return {
    async encrypt(plain) {
      if (!(await ss.isAsyncEncryptionAvailable())) throw new Error("OS encryption is not available");
      return ss.encryptStringAsync(plain);
    },
    async decrypt(encrypted) {
      return (await ss.decryptStringAsync(encrypted)).result;
    },
  };
}

interface ActiveRun {
  runId: string;
  projectId: string;
  providerId: string;
  host: ElectronBrowserHost;
  session: BrowserSession;
  cancel: () => void;
  approvals: Map<string, (d: ApprovalDecision) => void>;
  userInput:
    | ((r: { completed: boolean; note?: string; secrets?: { username?: string; password?: string } }) => void)
    | null;
  /** The kind of the pending user-input request ("credentials", "otp", …). */
  userInputKind?: string;
  runtime: AgentRuntime;
}

/**
 * Everything the main process owns: storage, secrets, providers and the active run. The renderer reaches it only
 * through validated IPC handlers (see ipc-handlers.ts).
 */
export class AppService {
  readonly storage: Storage;
  readonly repos: Repositories;
  readonly credentials: CredentialStore;
  readonly log: Logger;
  private readonly knowledge: KnowledgeService;
  /** Files picked in the composer, held here until the run starts; the renderer only gets a token and a preview. */
  private readonly pendingAttachments = new Map<string, Attachment>();
  /** Running chats by run id. Only the one shown in the UI has its browser view visible. */
  private readonly active = new Map<string, ActiveRun>();
  /** The run whose browser view is in the browser pane. */
  private shownRunId: string | undefined;
  /** Paths found by `@` file search, by token; the renderer only ever sees tokens and display names. */
  private readonly foundFiles = new Map<string, string>();
  private bounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
  /** The user's own browsing per project, shown when no running chat is on screen. */
  private readonly userBrowsers = new Map<string, UserBrowser>();
  /** The project whose browser the pane shows when no running chat is on screen. */
  private shownProjectId: string | undefined;

  constructor(
    readonly dataDir: string,
    cipher: Cipher,
    private readonly window: BaseWindow,
    private readonly send: (channel: EventChannel, payload: unknown) => void,
    readonly appVersion: string,
  ) {
    mkdirSync(dataDir, { recursive: true });
    this.log = createLogger({
      component: "desktop",
      level: process.env.SQA_LOG_LEVEL === "debug" ? "debug" : "info",
    });
    this.storage = openStorage(join(dataDir, "app.db"));
    this.repos = createRepositories(this.storage.db);
    this.credentials = new LayeredCredentialStore([
      new EncryptedFileCredentialStore(join(dataDir, "secrets.enc.json"), cipher),
      new EnvCredentialStore(),
    ]);
    this.knowledge = new KnowledgeService(this.repos.knowledge, new Redactor());
  }

  async init() {
    await this.repos.projects.ensureDefault();
    await FixtureManager.ensureBuiltins(this.repos.fixtures, join(this.dataDir, "fixtures"));
    // The mock provider is for tests only: it is created and listed only when SQA_ENABLE_MOCK is set.
    if (MOCK_ENABLED && !(await this.repos.providers.list()).some((p) => p.type === "mock"))
      await this.repos.providers.upsert({
        displayName: "Deterministic mock",
        type: "mock",
        baseUrl: null,
        model: "mock-sqa-1",
        apiKeyRef: null,
        customHeaders: {},
        capabilityOverrides: {},
        isDefault: true,
      });
    await this.recoverInterruptedRuns();
  }

  /**
   * Runs left unfinished by a crash are marked interrupted, with their open cases left open, so the user can resume
   * them (`resumeRun`) or close them (`discardRun`, which records the open cases as NOT_TESTED). Nothing resumes
   * automatically: the last data-changing action may or may not have happened, and the user decides.
   */
  private async recoverInterruptedRuns() {
    for (const run of await this.repos.runs.unfinished()) {
      await this.repos.runs.update(run.id, {
        state: "FAILED",
        failureReason: INTERRUPTED,
        endedAt: new Date().toISOString(),
      });
      await this.repos.events.append(run.id, "run_interrupted", { previousState: run.state });
      this.log.warn("marked run interrupted", { runId: run.id, previousState: run.state });
    }
  }

  /**
   * Adds a project document. The file is chosen in the native dialog by the user (`pick`); the renderer never sends a
   * path. Documents start as drafts and are used by the agent only after approval.
   */
  async ingestKnowledge(
    projectId: string,
    pick: () => Promise<string | undefined>,
    meta: { title?: string; environment?: string | null },
  ) {
    if (!(await this.repos.projects.get(projectId))) throw new Error("unknown project");
    const path = await pick();
    if (!path) return { cancelled: true as const };
    return {
      cancelled: false as const,
      ...(await this.knowledge.ingest(projectId, path, { ...meta, source: "upload" })),
    };
  }

  /**
   * Deletes a project and everything stored for it: database rows (runs cascade to their plans, evidence rows, events
   * and reports), files under the data directory, visual baselines, the browser profile, and the secrets referenced
   * by its environments. Refused while one of its runs is active.
   */
  /**
   * The folder a chat's commands and file tools work in: the project's chosen folder if it still exists, else the
   * home folder (`SQA_WORKSPACE_DIR` in tests), like a terminal that opens there.
   */
  workspaceFor(dir: string | null) {
    const chosen = dir && existsSync(dir) && statSync(dir).isDirectory() ? dir : undefined;
    return chosen ?? (process.env.SQA_WORKSPACE_DIR || homedir());
  }

  /** Sets the project's working folder; the dialog in ipc-handlers picks it. */
  async setWorkspace(projectId: string, dir: string | null) {
    if (dir !== null && !(existsSync(dir) && statSync(dir).isDirectory())) throw new Error("not a folder");
    const p = await this.repos.projects.update(projectId, { workspaceDir: dir });
    if (!p) throw new Error("unknown project");
    return { workspaceDir: p.workspaceDir, effective: this.workspaceFor(p.workspaceDir) };
  }

  async deleteProject(projectId: string) {
    if ([...this.active.values()].some((r) => r.projectId === projectId))
      throw new Error("stop the running test before deleting this project");
    if (projectId === DEFAULT_PROJECT_ID)
      throw new Error("chats without a project can't be deleted this way");
    const project = await this.repos.projects.get(projectId);
    if (!project) throw new Error("unknown project");
    const refs = project.environments.flatMap((e) => Object.values(e.credentialRefs));
    this.userBrowsers.get(projectId)?.dispose();
    this.userBrowsers.delete(projectId);
    const runIds = (await this.repos.projects.remove(projectId)) ?? [];
    for (const runId of runIds)
      for (const dir of ["runs", "evidence", "reports"])
        rmSync(join(this.dataDir, dir, runId), { recursive: true, force: true });
    rmSync(join(this.dataDir, "baselines", projectId), { recursive: true, force: true });
    for (const ref of refs) await this.credentials.delete(ref).catch(() => undefined);
    // Cookies and storage the target set during runs.
    await electronSession
      .fromPartition(`persist:project-${projectId}`)
      .clearStorageData()
      .catch(() => undefined);
    this.log.info("project deleted", { projectId, runs: runIds.length });
    return { removed: true, runs: runIds.length, runIds };
  }

  /** Deletes one chat (a run) with its steps, evidence, events and report files. A running chat must be stopped first. */
  async deleteRun(runId: string) {
    if (this.active.has(runId)) throw new Error("stop this chat before deleting it");
    if (!(await this.repos.runs.get(runId))) throw new Error("unknown chat");
    await this.repos.runs.remove(runId);
    for (const dir of ["runs", "evidence", "reports"])
      rmSync(join(this.dataDir, dir, runId), { recursive: true, force: true });
    this.log.info("chat deleted", { runId });
    return { removed: true };
  }

  /**
   * Updates an environment. The allowed domains always include the target host. New credential values go to the
   * encrypted store under stable reference names; empty values remove a credential.
   */
  async updateEnvironment(input: {
    projectId: string;
    environmentId: string;
    name?: string;
    baseUrl?: string;
    kind?: EnvironmentKind;
    allowedDomains?: string[];
    actionMode?: ActionMode;
    credentials?: { username?: string; password?: string };
    clearCredentials?: boolean;
  }) {
    const env = await this.repos.projects.environment(input.environmentId);
    if (!env || env.projectId !== input.projectId) throw new Error("unknown environment");
    const baseUrl = input.baseUrl ?? env.baseUrl;
    const host = new URL(baseUrl).hostname;
    const domains = input.allowedDomains ?? (input.baseUrl ? [host] : env.allowedDomains);
    const refs = { ...env.credentialRefs };
    if (input.clearCredentials) {
      for (const ref of Object.values(refs)) await this.credentials.delete(ref);
      for (const k of Object.keys(refs)) delete refs[k];
    }
    for (const [name, value] of Object.entries(input.credentials ?? {})) {
      if (value === undefined) continue;
      const ref = refs[name] ?? `${input.projectId}.${name}`;
      if (value) {
        await this.credentials.set(ref, value);
        refs[name] = ref;
      } else {
        await this.credentials.delete(ref);
        delete refs[name];
      }
    }
    return this.repos.projects.updateEnvironment(env.id, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      baseUrl,
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      allowedDomains: [...new Set([host, ...domains])],
      ...(input.actionMode !== undefined ? { actionMode: input.actionMode } : {}),
      credentialRefs: refs,
    });
  }

  memories(projectId: string) {
    return this.repos.memory.list(projectId);
  }

  async updateMemory(
    projectId: string,
    memoryId: string,
    patch: { key?: string; value?: string; confirmed?: boolean },
  ) {
    const redactor = new Redactor();
    const clean = {
      ...(patch.key !== undefined ? { key: redactor.text(patch.key) } : {}),
      ...(patch.value !== undefined ? { value: redactor.text(patch.value) } : {}),
      ...(patch.confirmed !== undefined ? { confirmed: patch.confirmed } : {}),
    };
    if (!(await this.repos.memory.update(projectId, memoryId, clean))) throw new Error("unknown memory");
    return this.repos.memory.get(projectId, memoryId);
  }

  async removeMemory(projectId: string, memoryId: string) {
    if (!(await this.repos.memory.remove(projectId, memoryId))) throw new Error("unknown memory");
  }

  /** Visual comparisons of a run. `isBaseline` is true when the run's screenshot is the stored baseline. */
  async visualComparisons(runId: string) {
    const d = await this.repos.runs.detail(runId);
    if (!d) throw new Error("unknown run");
    const baselines = new VisualBaselines(join(this.dataDir, "baselines", d.projectId));
    return d.evidence
      .filter((e) => e.type === "visual_diff" && e.inline)
      .map((e) => {
        const v = e.inline as VisualInline;
        const shot = d.evidence.find((x) => x.id === v.screenshotEvidenceId);
        return {
          evidenceId: e.id,
          name: v.name,
          path: v.path,
          viewport: v.viewport,
          outcome: v.outcome,
          diffRatio: v.diffRatio,
          screenshotEvidenceId: v.screenshotEvidenceId ?? null,
          diffEvidenceId: v.diffEvidenceId ?? null,
          acceptable: Boolean(v.baselineKey && shot?.storagePath),
          isBaseline: Boolean(v.baselineKey && shot && baselines.hash(v.baselineKey) === shot.contentHash),
        };
      });
  }

  /**
   * Replaces the project's baseline for one view with the screenshot a run recorded. The key and the file both come
   * from stored evidence; the file must resolve inside the run's evidence directory.
   */
  async acceptVisualBaseline(runId: string, evidenceId: string) {
    const d = await this.repos.runs.detail(runId);
    if (!d) throw new Error("unknown run");
    const ev = d.evidence.find((e) => e.id === evidenceId && e.type === "visual_diff" && e.inline);
    const v = ev?.inline as VisualInline | undefined;
    if (!v?.baselineKey || !v.screenshotEvidenceId) throw new Error("not a visual comparison");
    const shot = d.evidence.find((e) => e.id === v.screenshotEvidenceId);
    if (!shot?.storagePath || shot.mimeType !== "image/png") throw new Error("the screenshot is missing");
    const dir = join(this.dataDir, "evidence", runId);
    const full = normalize(join(dir, shot.storagePath));
    const rel = relative(dir, full);
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
      throw new Error("evidence path outside the run directory");
    const png = readFileSync(full);
    if (sha256(png) !== shot.contentHash) throw new Error("the screenshot does not match its recorded hash");
    new VisualBaselines(join(this.dataDir, "baselines", d.projectId)).accept(v.baselineKey, png);
    await this.repos.events.append(runId, "baseline_accepted", {
      evidenceId,
      name: v.name,
      viewport: v.viewport,
    });
    return { accepted: true };
  }

  /** Deletes one document version; the version before it, if any, becomes current again. */
  async removeKnowledge(projectId: string, documentId: string) {
    if (!(await this.repos.knowledge.removeVersion(projectId, documentId)))
      throw new Error("unknown document");
    return { removed: true };
  }

  async approveKnowledge(projectId: string, documentId: string) {
    const doc = (await this.repos.knowledge.documents(projectId)).find((d) => d.id === documentId);
    if (!doc) throw new Error("unknown document");
    await this.knowledge.approve(projectId, documentId);
  }

  /**
   * Builds a finished run's report as PDF, Word or Markdown. The PDF is the HTML report printed by Chromium in a hidden,
   * sandboxed window with JavaScript off. The readable report holds no screenshots, ids or file paths, so it can be
   * handed on as it is.
   */
  async exportReport(runId: string, format: "pdf" | "docx" | "md") {
    const input = await reportInput(this.repos, runId, { appVersion: this.appVersion });
    if (!input.run.endedAt) throw new Error("the run has not finished yet");
    const model = buildReportModel(input);
    const name = `sqa-report-${reportTitle(model)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80)}`;
    if (format === "md") return { name: `${name}.md`, data: Buffer.from(renderMarkdown(model)) };
    if (format === "docx") return { name: `${name}.docx`, data: await renderDocx(model) };
    const html = renderHtml(model);
    const win = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, javascript: false, contextIsolation: true, nodeIntegration: false },
    });
    // A file, not a data: URL: a long report passes Chromium's 2 MB URL limit.
    const dir = join(this.dataDir, "tmp");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${newId("print")}.html`);
    writeFileSync(file, html);
    try {
      // Nothing in the report should load anything; a navigation away would mean an injected link was followed.
      win.webContents.on("will-navigate", (e) => e.preventDefault());
      await win.loadFile(file);
      const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize: "A4" });
      return { name: `${name}.pdf`, data: pdf };
    } finally {
      win.destroy();
      rmSync(file, { force: true });
    }
  }

  /** Writes an exported report to a path the user chose in the save dialog. */
  writeExport(path: string, data: Buffer) {
    writeFileSync(path, data);
  }

  /** What resuming an interrupted run would mean, for the confirmation dialog. */
  async resumeInfo(runId: string) {
    const run = await this.repos.runs.get(runId);
    if (!run || run.failureReason !== INTERRUPTED) throw new Error("run is not interrupted");
    const state = await loadRecoveryState(this.repos, runId);
    return {
      runId,
      steps: state.stepSeq,
      openCases: state.detail.cases.filter((c) => !c.status).length,
      unresolvedMutation: state.unresolvedMutation ? { tool: state.unresolvedMutation.tool } : null,
    };
  }

  async discardRun(runId: string) {
    const run = await this.repos.runs.get(runId);
    if (!run || run.failureReason !== INTERRUPTED) throw new Error("run is not interrupted");
    const detail = await this.repos.runs.detail(runId);
    for (const c of detail?.cases ?? [])
      if (!c.status)
        await this.repos.runData.updateCase(c.id, {
          status: "NOT_TESTED",
          statusReason: "the application stopped before this case finished",
        });
    await this.repos.runs.update(runId, {
      failureReason: "interrupted: the application stopped while the run was in progress",
    });
    await this.repos.events.append(runId, "run_discarded", {});
  }

  get activeRunId() {
    return [...this.active.keys()].at(-1);
  }

  get activeRunIds() {
    return [...this.active.keys()];
  }

  providerPresets() {
    return PROVIDER_PRESETS;
  }

  /** Saved providers the user can pick. The mock is hidden unless tests enabled it. */
  async listProviders() {
    return (await this.repos.providers.list()).filter((p) => MOCK_ENABLED || p.type !== "mock");
  }

  saveProvider(input: Parameters<AppService["repos"]["providers"]["upsert"]>[0]) {
    if (input.type === "mock" && !MOCK_ENABLED)
      throw new Error("the mock provider is only available in tests");
    return this.repos.providers.upsert({ ...input, customHeaders: {}, capabilityOverrides: {} });
  }

  /**
   * Deletes a saved provider and its stored API key. Past runs keep their provider label. Refused while the active run
   * uses it. If it was the default, the oldest remaining provider becomes the default.
   */
  async deleteProvider(id: string) {
    const row = await this.repos.providers.get(id);
    if (!row || (row.type === "mock" && !MOCK_ENABLED)) throw new Error("unknown provider");
    if ([...this.active.values()].some((r) => r.providerId === id))
      throw new Error("stop the running test before deleting this provider");
    await this.repos.providers.delete(id);
    const shared = (await this.repos.providers.list()).some((p) => p.apiKeyRef === row.apiKeyRef);
    if (row.apiKeyRef && !shared) await this.credentials.delete(row.apiKeyRef).catch(() => undefined);
    const rest = await this.listProviders();
    const next = rest[0];
    if (row.isDefault && next && !rest.some((p) => p.isDefault))
      await this.repos.providers.upsert({ ...next, isDefault: true });
    this.log.info("provider deleted", { providerId: id });
    return { removed: true };
  }

  async providerConfig(id: string) {
    const row = await this.repos.providers.get(id);
    if (!row || (row.type === "mock" && !MOCK_ENABLED)) throw new Error("unknown provider");
    return ProviderConfig.parse({ ...row, baseUrl: row.baseUrl ?? null });
  }

  /** Models for the picker, from a saved provider or from the unsaved form (whose key is used once, not stored). */
  async providerModels(input: {
    id?: string;
    type?: ProviderConfig["type"];
    baseUrl?: string | null;
    apiKey?: string;
  }) {
    if (input.id) {
      const cfg = await this.providerConfig(input.id);
      const key = input.apiKey || (cfg.apiKeyRef ? await this.credentials.get(cfg.apiKeyRef) : undefined);
      return listModels(
        input.type ?? cfg.type,
        input.baseUrl !== undefined ? input.baseUrl : cfg.baseUrl,
        key,
      );
    }
    if (!input.type) throw new Error("choose a provider type");
    return listModels(input.type, input.baseUrl, input.apiKey || undefined);
  }

  /** Saved providers that can transcribe dictation (OpenAI-style ones; Anthropic has no speech-to-text API). */
  async voiceProviders() {
    return (await this.listProviders())
      .filter((p) => p.type === "mock" || canTranscribe(p.type as ProviderConfig["type"]))
      .map((p) => ({
        id: p.id,
        displayName: p.displayName,
        model: p.type === "mock" ? "mock" : transcriptionModel(p as Pick<ProviderConfig, "baseUrl" | "type">),
      }));
  }

  /**
   * Dictation: the recording goes to the chosen provider's speech-to-text endpoint and only the text comes back. The
   * audio is never written to disk, logged or sent to the agent. The test mock answers with a fixed sentence.
   */
  async transcribe(input: { providerId: string; mimeType: string; audio: Buffer; language?: string }) {
    const cfg = await this.providerConfig(input.providerId);
    if (cfg.type === "mock") {
      audioFormat(input.mimeType);
      return { text: "Check the login page" };
    }
    const key = cfg.apiKeyRef ? await this.credentials.get(cfg.apiKeyRef) : undefined;
    const { text } = await transcribe(cfg, key, {
      audio: input.audio,
      mimeType: input.mimeType,
      ...(input.language ? { language: input.language } : {}),
    });
    this.log.info("dictation transcribed", { providerId: cfg.id, bytes: input.audio.byteLength });
    return { text };
  }

  async testProvider(id: string) {
    const cfg = await this.providerConfig(id);
    const key = cfg.apiKeyRef ? await this.credentials.get(cfg.apiKeyRef) : undefined;
    return createProvider(cfg, key).testConnection();
  }

  setBrowserBounds(b: { x: number; y: number; width: number; height: number; visible: boolean }) {
    this.bounds = b;
    this.layoutViews();
  }

  /**
   * Shows the browser view of the chat on screen; the others keep running hidden. With no running chat on screen,
   * the pane shows the project's own browser, which the user drives like a normal browser.
   */
  showRun(runId: string | null, projectId?: string) {
    this.shownRunId = runId ?? undefined;
    if (projectId) this.shownProjectId = projectId;
    this.layoutViews();
    return { shown: !!runId && this.active.has(runId) };
  }

  private layoutViews() {
    const shown = this.shownRunId && this.active.has(this.shownRunId) ? this.shownRunId : undefined;
    for (const [id, r] of this.active) r.host.setBounds(this.bounds, this.bounds.visible && id === shown);
    for (const [projectId, b] of this.userBrowsers)
      b.setBounds(this.bounds, this.bounds.visible && !shown && projectId === this.shownProjectId);
  }

  /** The project's user browser, created (with no tabs) on first use. */
  userBrowser(projectId: string) {
    let b = this.userBrowsers.get(projectId);
    if (!b) {
      b = new UserBrowser({
        window: this.window,
        partition: `persist:project-${projectId}`,
        onChange: (tabs) => this.send("browser:update", { projectId, tabs }),
      });
      this.userBrowsers.set(projectId, b);
      this.layoutViews();
    }
    return b;
  }

  browserTabs(projectId: string) {
    return this.userBrowsers.get(projectId)?.list() ?? [];
  }

  /**
   * The project's environment for a run started from the composer. The target is the first web address in the goal,
   * else (for a message about testing a site) the page open in the project's browser or the environment the project
   * already has, else none: a general chat with any site allowed (`GENERAL_URL`). The project keeps
   * one environment, re-pointed when the target changes. Every host written in the message or its attached brief files
   * is allowed (`briefTarget`; a re-pointed environment adds them to its list), and the environment's kind is the most
   * production-like of them (unknown hosts count as production).
   */
  async resolveEnvironment(projectId: string, goal: string, briefTexts: string[] = []) {
    const project = await this.repos.projects.get(projectId);
    if (!project) throw new Error("unknown project");
    const fromBrief = briefTarget([goal, ...briefTexts]);
    const fromGoal = fromBrief?.baseUrl;
    const browsing = this.userBrowsers.get(projectId)?.activeUrl;
    const existing = project.environments.find((e) => e.baseUrl !== GENERAL_URL);
    // Without an address, the open page (or the project's site) is the target only for a message about testing a
    // site; anything else, including work on code ("fix the failing tests in this folder"), is a general chat.
    const aboutTesting =
      /\b(test|qa|check|audit|verify|explore|smoke|regression|accessib\w*|a11y|log ?in|sign ?in|flows?|site|page)\b/i.test(
        goal,
      ) &&
      !/\b(code|file|folder|repo|repository|script|command|terminal|function|compile|build|npm|git|unit tests?)\b/i.test(
        goal,
      );
    const target =
      fromGoal ??
      (aboutTesting && browsing && !/google\.[a-z.]+\/search/.test(browsing) ? browsing : undefined);
    if (!target) {
      if (existing && aboutTesting) return existing;
      // No site named: a general chat (questions, coding, research). Its browser may go anywhere.
      return (
        project.environments.find((e) => e.baseUrl === GENERAL_URL) ??
        this.repos.projects.addEnvironment({
          projectId,
          name: "General chat",
          baseUrl: GENERAL_URL,
          kind: "production",
          allowedDomains: ["*"],
          credentialRefs: {},
          qaRecordPrefixes: [],
          actionMode: null,
        })
      );
    }
    // The run starts at the first address given; it may visit every host the user wrote (and their subdomains).
    const next = fromBrief ?? briefTarget([target])!;
    if (existing) {
      const merged = repoint(existing, next);
      if (
        existing.baseUrl === merged.baseUrl &&
        merged.allowedDomains.every((d) => existing.allowedDomains.includes(d))
      )
        return existing;
      const updated = await this.repos.projects.updateEnvironment(existing.id, merged);
      return updated!;
    }
    return this.repos.projects.addEnvironment({
      projectId,
      name: next.name,
      baseUrl: next.baseUrl,
      kind: next.kind,
      allowedDomains: next.allowedDomains,
      credentialRefs: {},
      qaRecordPrefixes: [],
      actionMode: null,
    });
  }

  /** Continues an interrupted run in a fresh browser session, with the provider chosen now. */
  async resumeRun(input: { runId: string; providerId: string; model?: string }) {
    const run = await this.repos.runs.get(input.runId);
    if (!run || run.failureReason !== INTERRUPTED) throw new Error("run is not interrupted");
    return this.startRun({
      projectId: run.projectId,
      environmentId: run.environmentId,
      providerId: input.providerId,
      ...(input.model ? { model: input.model } : {}),
      goal: run.goal,
      resumeRunId: run.id,
    });
  }

  /**
   * Reads files picked in the composer. Images (PNG, JPEG, GIF, WebP up to 5 MB) are kept as images; documents go
   * through the same extraction as project knowledge and are kept as text (up to 200k characters each).
   */
  async attachFiles(files: { name: string; data: Buffer }[]) {
    const out: { token: string; name: string; kind: Attachment["kind"]; size: number; preview?: string }[] =
      [];
    for (const { name, data } of files) {
      const size = data.length;
      const webp = data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP";
      const mediaType = webp ? "image/webp" : sniff(data, name);
      let attachment: Attachment;
      if ((ATTACHMENT_IMAGE_TYPES as readonly string[]).includes(mediaType)) {
        if (size > MAX_IMAGE_BYTES) throw new Error(`${name} is larger than 5 MB`);
        attachment = {
          kind: "image",
          name,
          mediaType: mediaType as (typeof ATTACHMENT_IMAGE_TYPES)[number],
          data: data.toString("base64"),
        };
      } else {
        // Extraction reads from disk; the copy lives only for the call.
        const dir = join(this.dataDir, "tmp");
        mkdirSync(dir, { recursive: true });
        const tmp = join(dir, `${newId("att")}-${basename(name).replace(/[^\w.-]+/g, "_")}`);
        writeFileSync(tmp, data);
        try {
          const doc = await extractDocument(tmp, name);
          const text = doc.text.trim();
          if (!text) throw new Error(`no text could be read from ${name}`);
          attachment = {
            kind: "text",
            name,
            mediaType: doc.mimeType,
            text: text.slice(0, MAX_ATTACHMENT_CHARS),
          };
        } catch (e) {
          throw new Error(`${name}: ${(e as Error).message}`);
        } finally {
          rmSync(tmp, { force: true });
        }
      }
      const token = newId("att");
      this.pendingAttachments.set(token, attachment);
      out.push({
        token,
        name,
        kind: attachment.kind,
        size,
        ...(attachment.kind === "image"
          ? { preview: `data:${attachment.mediaType};base64,${attachment.data}` }
          : {}),
      });
    }
    return out;
  }

  discardAttachment(token: string) {
    this.pendingAttachments.delete(token);
    return { removed: true };
  }

  /** Attachments for a run: picked files by token, and project documents mentioned with `@` by id (their text). */
  private async collectAttachments(projectId: string, tokens: string[], documentIds: string[]) {
    const out: Attachment[] = [];
    for (const token of tokens) {
      const a = this.pendingAttachments.get(token);
      if (!a) throw new Error("an attached file is no longer available; attach it again");
      out.push(a);
    }
    if (documentIds.length) {
      const docs = await this.repos.knowledge.documents(projectId);
      const sections = await this.repos.knowledge.sections(documentIds);
      for (const id of documentIds) {
        const doc = docs.find((d) => d.id === id);
        if (!doc) throw new Error("a mentioned document no longer exists");
        const text = sections
          .filter((s) => s.documentId === id)
          .map((s) => `## ${s.heading}\n${s.content}`)
          .join("\n\n");
        out.push({
          kind: "text",
          name: `${doc.title} (v${doc.version})`,
          mediaType: doc.mimeType,
          text: text.slice(0, MAX_ATTACHMENT_CHARS),
        });
      }
    }
    return out;
  }

  async startRun(input: {
    projectId: string;
    /** Omitted: resolved from the goal and the project's browser (`resolveEnvironment`). */
    environmentId?: string;
    providerId: string;
    /** Mode picked in the composer; the environment's saved mode otherwise. */
    mode?: ActionMode;
    /** Model picked in the composer for this run; the provider's saved model otherwise. */
    model?: string;
    /** One agent or the QA team, picked in the composer; a continued run keeps its own otherwise. */
    agents?: AgentSetup;
    /** Screenshots as evidence, from the composer; a continued run keeps its own otherwise. */
    screenshots?: boolean;
    goal: string;
    /** Tokens from `attachFiles`. */
    attachments?: string[];
    /** Project knowledge documents mentioned with `@`. */
    mentions?: string[];
    scope?: ScopeProfile;
    resumeRunId?: string;
    /** Continue this ended run in the same chat with a new message. */
    followUp?: string;
  }) {
    if (this.active.size >= MAX_ACTIVE_RUNS)
      throw new Error(`up to ${MAX_ACTIVE_RUNS} chats can run at once; wait for one to finish or stop it`);
    if (input.resumeRunId && this.active.has(input.resumeRunId))
      throw new Error("that chat is already running");
    const attachments = await this.collectAttachments(
      input.projectId,
      input.attachments ?? [],
      input.mentions ?? [],
    );
    for (const token of input.attachments ?? []) this.pendingAttachments.delete(token);
    const env = input.environmentId
      ? await this.repos.projects.environment(input.environmentId)
      : await this.resolveEnvironment(
          input.projectId,
          input.followUp ?? input.goal,
          attachments.flatMap((a) => (a.kind === "text" ? [a.text] : [])),
        );
    if (!env || env.projectId !== input.projectId) throw new Error("unknown environment");
    const saved = await this.providerConfig(input.providerId);
    const cfg = input.model ? { ...saved, model: input.model } : saved;
    const apiKey = cfg.apiKeyRef ? await this.credentials.get(cfg.apiKeyRef) : undefined;
    if (cfg.type !== "mock" && cfg.apiKeyRef && !apiKey)
      throw new Error(`no secret stored for ${cfg.apiKeyRef}`);
    const provider = createProvider(cfg, apiKey);
    // One list shared with the runtime: a host the user allows during the run is added to it (`onHostAllowed`).
    const allowed = env.allowedDomains.length ? [...env.allowedDomains] : [new URL(env.baseUrl).hostname];
    const project = await this.repos.projects.get(input.projectId);
    const host = new ElectronBrowserHost({
      window: this.window,
      partition: `persist:project-${input.projectId}`,
      allowedHost: (h) => hostAllowed(h, allowed),
      onBlockedNavigation: (url) => {
        this.push(runIdRef.id, { type: "event", event: "navigation_blocked", payload: { url } });
        // Recorded in the run's audit log too, not only shown in the UI.
        if (runIdRef.id)
          void this.repos.events.append(runIdRef.id, "navigation_blocked", { url }).catch(() => undefined);
      },
    });
    host.setBounds(this.bounds, false);
    const runIdRef = { id: "" };
    const approvals = new Map<string, (d: ApprovalDecision) => void>();
    const state: Partial<ActiveRun> = { approvals, userInput: null, host };
    const human: HumanInterface = {
      approve: (request) =>
        new Promise((resolve) => {
          approvals.set(request.id, resolve);
          this.notify(runIdRef.id, input.goal, { kind: "approval", request });
        }),
      userInput: async (request) => {
        this.notify(runIdRef.id, input.goal, { kind: "input", request });
        // The user takes over the same browser view; the agent's actions are rejected until they return control.
        await state.session?.setController("user");
        this.push(runIdRef.id, { type: "controller", controller: "user" });
        this.push(runIdRef.id, { type: "event", event: "takeover", payload: { kind: request.kind } });
        return new Promise((resolve) => {
          state.userInput = resolve;
          state.userInputKind = request.kind;
        });
      },
    };
    const r = await createRun({
      onHostAllowed: (h) => {
        if (!allowed.includes(h)) allowed.push(h);
      },
      repos: this.repos,
      credentials: this.credentials,
      dataDir: this.dataDir,
      projectId: input.projectId,
      environmentId: env.id,
      ...(input.mode ? { actionMode: input.mode } : {}),
      ...(input.agents ? { agents: input.agents } : {}),
      ...(input.screenshots !== undefined ? { screenshots: input.screenshots } : {}),
      providerConfigId: cfg.id,
      providerLabel: `${cfg.displayName} (${cfg.model})`,
      provider,
      system: SYSTEM_PROMPT,
      goal: input.goal,
      attachments: input.followUp === undefined ? attachments : undefined,
      ...(input.followUp !== undefined ? { followUp: { text: input.followUp, attachments } } : {}),
      scope: input.scope,
      resumeRunId: input.resumeRunId,
      workspace: this.workspaceFor(project?.workspaceDir ?? null),
      host,
      human,
      fixtures: (c) =>
        new FixtureManager(this.repos.fixtures, {
          projectId: input.projectId,
          libraryDir: join(this.dataDir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k) => this.knowledge.retriever(input.projectId, k),
      downloads: { analyze: (p, f, m) => analyzeFile(p, f, m) },
      log: this.log,
      appVersion: this.appVersion,
      onUpdate: (id, u) => this.push(id, u),
      // Address bar and tab strip in the browser pane follow the session.
      onSession: (id, session, redactor) => {
        session.on((e) => {
          if (e.type === "tabs") this.push(id, { type: "event", event: "tabs", payload: { tabs: e.tabs } });
          else if (e.type === "navigated")
            this.push(id, { type: "event", event: "navigated", payload: { url: e.url } });
          // The agent's cursor is drawn by the session through the host (`showPointer`), which waits for it to arrive.
          else if (e.type === "dialog")
            this.notify(id, input.goal, {
              kind: "dialog",
              type: e.dialog.type,
              message: redactor.text(e.dialog.message),
            });
        });
      },
    });
    runIdRef.id = r.run.id;
    Object.assign(state, {
      runId: r.run.id,
      projectId: input.projectId,
      providerId: cfg.id,
      session: r.session,
      runtime: r.runtime,
      cancel: () => r.runtime.cancel(),
    });
    this.active.set(r.run.id, state as ActiveRun);
    // A new or continued chat is the one on screen.
    this.shownRunId = r.run.id;
    this.layoutViews();
    this.push(r.run.id, {
      type: "event",
      event: "run_created",
      payload: { scope: r.scope, environment: r.classification },
    });
    void r.runtime
      .run()
      .catch((error: Error) => this.log.error("run crashed", { runId: r.run.id, error: error.message }))
      .finally(async () => {
        await r.dispose();
        await host.dispose().catch(() => undefined);
        this.active.delete(r.run.id);
        this.layoutViews();
        this.push(r.run.id, { type: "event", event: "run_finished", payload: {} });
        this.notify(r.run.id, input.goal, { kind: "ended", state: r.runtime.state });
      });
    return {
      runId: r.run.id,
      scope: r.scope,
      effectiveEnvironment: r.classification.effective,
      productionLike: isProductionLike(r.classification.effective),
    };
  }

  /**
   * Continues an ended chat with a new message, like a follow-up prompt in Claude Code: the run reopens with its plan,
   * discoveries and transcript (including files attached earlier), and the model gets the message and any new files.
   */
  async continueRun(input: {
    runId: string;
    providerId: string;
    model?: string;
    mode?: ActionMode;
    agents?: AgentSetup;
    screenshots?: boolean;
    text: string;
    attachments?: string[];
    mentions?: string[];
  }) {
    const run = await this.repos.runs.get(input.runId);
    if (!run) throw new Error("unknown run");
    if (this.active.has(run.id))
      throw new Error("that chat is still running; send the message to it instead");
    if (!run.endedAt) throw new Error("the run has not ended");
    return this.startRun({
      projectId: run.projectId,
      environmentId: run.environmentId,
      providerId: input.providerId,
      ...(input.model ? { model: input.model } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.agents ? { agents: input.agents } : {}),
      ...(input.screenshots !== undefined ? { screenshots: input.screenshots } : {}),
      goal: run.goal,
      resumeRunId: run.id,
      followUp: input.text,
      ...(input.attachments ? { attachments: input.attachments } : {}),
      ...(input.mentions ? { mentions: input.mentions } : {}),
    });
  }

  /**
   * A message typed into a running chat. If the agent waits for the user (a one-time code, a question), it answers
   * that and gives control back to the agent; otherwise the agent reads it at its next turn.
   */
  async sendMessage(input: { runId: string; text: string; attachments?: string[]; mentions?: string[] }) {
    const r = this.active.get(input.runId);
    if (!r) throw new Error("run is not active");
    const attachments = await this.collectAttachments(
      r.projectId,
      input.attachments ?? [],
      input.mentions ?? [],
    );
    for (const token of input.attachments ?? []) this.pendingAttachments.delete(token);
    const waiting = r.userInput;
    const result = await r.runtime.sendUserMessage(input.text, attachments);
    // The runtime settled the user's turn; clear the pending resolver the UI would otherwise answer later.
    if (result.delivered !== "queued" && waiting === r.userInput) r.userInput = null;
    return result;
  }

  /** Changes a running chat's mode; the agent's next action is decided under it. */
  async setRunMode(runId: string, mode: ActionMode) {
    const r = this.active.get(runId);
    if (!r) throw new Error("run is not active");
    await r.runtime.setActionMode(mode);
    return { mode };
  }

  /**
   * Sign-in details for the agent's "credentials" request. They go to the runtime as run-only secrets (redacted
   * everywhere, filled by ref); nothing is stored.
   */
  submitCredentials(runId: string, username: string, password: string) {
    const r = this.active.get(runId);
    if (!r) throw new Error("run is not active");
    const resolve = r.userInput;
    if (!resolve || r.userInputKind !== "credentials")
      throw new Error("the agent is not asking for sign-in details");
    r.userInput = null;
    resolve({ completed: true, secrets: { username, password } });
  }

  cancelRun(runId: string) {
    const r = this.active.get(runId);
    if (!r) throw new Error("run is not active");
    r.userInput?.({ completed: false, note: "cancelled" });
    for (const resolve of r.approvals.values()) resolve("reject");
    r.cancel();
  }

  decideApproval(approvalId: string, decision: ApprovalDecision) {
    const r = [...this.active.values()].find((x) => x.approvals.has(approvalId));
    const resolve = r?.approvals.get(approvalId);
    if (!r || !resolve) throw new Error("no pending approval with that id");
    r.approvals.delete(approvalId);
    if (decision === "take_control") {
      void r.session.setController("user");
      this.push(r.runId, { type: "controller", controller: "user" });
    }
    resolve(decision);
  }

  returnControl(runId: string, completed: boolean, note?: string) {
    const r = this.active.get(runId);
    if (!r) throw new Error("run is not active");
    const resolve = r.userInput;
    if (!resolve) throw new Error("the agent is not waiting for the user");
    r.userInput = null;
    resolve({ completed, note });
  }

  /**
   * `@` file search, like Claude Code's: walks the home folder (or `SQA_E2E_FILE_ROOT` in tests) breadth-first for
   * files whose path matches the query, skipping dependency, build and system folders and hidden ones. Returns tokens
   * and display paths only; the renderer can't name a path, so it can only attach what the search found.
   */
  async searchFiles(query: string) {
    const root = process.env.SQA_E2E_FILE_ROOT || homedir();
    const q = query.toLowerCase();
    const results: { token: string; name: string; path: string; size: number }[] = [];
    const queue = [root];
    let visited = 0;
    const deadline = Date.now() + 1500;
    while (queue.length && results.length < 30 && visited < 4000 && Date.now() < deadline) {
      const dir = queue.shift()!;
      visited++;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const full = join(dir, e.name);
        const rel = relative(root, full);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !SKIP_DIRS.has(rel) && rel.split(sep).length < 8) queue.push(full);
          continue;
        }
        if (!e.isFile() || !MENTIONABLE.test(e.name)) continue;
        if (q && !rel.toLowerCase().includes(q)) continue;
        let size = 0;
        try {
          size = statSync(full).size;
        } catch {
          continue;
        }
        const token = newId("file");
        this.foundFiles.set(token, full);
        results.push({ token, name: e.name, path: rel, size });
        if (results.length >= 30) break;
      }
    }
    // Keep the token table bounded; old searches' tokens expire.
    while (this.foundFiles.size > 500) this.foundFiles.delete(this.foundFiles.keys().next().value!);
    // Exact name matches first, then shorter paths.
    const score = (r: (typeof results)[number]) =>
      (r.name.toLowerCase().startsWith(q) ? 0 : 1) * 1000 + r.path.length;
    return results.sort((a, b) => score(a) - score(b)).slice(0, 20);
  }

  /**
   * The chat of a run, rebuilt from its event log and steps (all redacted): user prompts and follow-ups with their
   * file names, the agent's messages and summaries, tool steps, and notable events, in order. Used to reopen a chat
   * from history and to keep the conversation on screen when a follow-up continues it.
   */
  async chatHistory(runId: string) {
    const detail = await this.repos.runs.detail(runId);
    if (!detail) throw new Error("unknown run");
    const events = await this.repos.events.list(runId);
    type Item =
      | {
          kind: "message";
          role: "user" | "assistant" | "system";
          /** The QA team member that wrote an assistant message. */
          agent?: string;
          text: string;
          at: number;
          attachments?: string[];
        }
      | {
          kind: "tool";
          stepId: string;
          seq: number;
          tool: string;
          target?: string;
          status: string;
          reason?: string;
          error?: string;
          durationMs?: number;
          at: number;
        }
      | { kind: "event"; event: string; payload: unknown; at: number };
    const items: Item[] = [];
    const at = (iso: string) => Date.parse(iso.endsWith("Z") ? iso : `${iso}Z`) || 0;
    const shown = new Set([
      "takeover",
      "navigation_blocked",
      "network_blocked",
      "result_rejected",
      "approval_decided",
      "loop_detected",
      "run_failed",
      "report_generated",
      "run_finished",
    ]);
    for (const e of events) {
      const p = (e.payload ?? {}) as { goal?: string; text?: string; files?: string[] };
      const time = at(e.createdAt);
      const files = p.files?.length ? { attachments: p.files } : {};
      if (e.type === "run_started")
        items.push({ kind: "message", role: "user", text: p.goal ?? detail.goal, at: time, ...files });
      else if (e.type === "run_continued" || e.type === "user_message")
        items.push({ kind: "message", role: "user", text: p.text ?? "", at: time, ...files });
      else if (e.type === "assistant_message")
        items.push({
          kind: "message",
          role: "assistant",
          text: p.text ?? "",
          at: time,
          ...((p as { agent?: string }).agent ? { agent: (p as { agent: string }).agent } : {}),
        });
      else if (e.type === "agent_turn") {
        const t = e.payload as { from: TeamRole; to: TeamRole; note?: string };
        items.push({
          kind: "message",
          role: "system",
          text: `${roleLabel(t.from)} → ${roleLabel(t.to)}${t.note ? `: ${t.note}` : ""}`,
          at: time,
        });
      } else if (e.type === "budget_exceeded")
        items.push({
          kind: "message",
          role: "system",
          text: `Wrapping up: ${(e.payload as { reason: string }).reason}.`,
          at: time,
        });
      else if (shown.has(e.type)) items.push({ kind: "event", event: e.type, payload: e.payload, at: time });
    }
    // Runs from before chat messages were logged still show their goal.
    if (!items.some((i) => i.kind === "message" && i.role === "user"))
      items.unshift({ kind: "message", role: "user", text: detail.goal, at: at(detail.startedAt) });
    for (const st of detail.steps) {
      const args = (st.arguments ?? {}) as { targetName?: string };
      items.push({
        kind: "tool",
        stepId: st.id,
        seq: st.seq,
        tool: st.tool,
        ...(args.targetName ? { target: args.targetName } : {}),
        status: st.policyDecision === "deny" ? "denied" : st.ok === null ? "error" : st.ok ? "ok" : "error",
        ...(st.reason ? { reason: st.reason } : {}),
        ...(st.error ? { error: st.error } : {}),
        ...(st.durationMs !== null ? { durationMs: st.durationMs } : {}),
        at: at(st.createdAt),
      });
    }
    // Stable sort: same-millisecond items keep event order, and events sort before the steps they caused.
    return {
      runId,
      goal: detail.goal,
      state: detail.state,
      finished: !this.active.has(runId),
      startedAt: at(detail.startedAt),
      endedAt: detail.endedAt ? at(detail.endedAt) : null,
      usage: { inputTokens: detail.inputTokens, outputTokens: detail.outputTokens, steps: detail.stepCount },
      // The provider and model this chat last ran with, so reopening it keeps its own model pick.
      selection: {
        providerId: detail.providerConfigId,
        model: /\(([^()]+)\)$/.exec(detail.providerLabel)?.[1] ?? "",
      },
      // One agent or the QA team: the chat keeps its own setup, like its model.
      agents: detail.agents === "team" ? ("team" as const) : ("single" as const),
      items: items.sort((a, b) => a.at - b.at).slice(-2000),
    };
  }

  /** Reads a file found by `searchFiles` as an attachment. */
  async attachFound(token: string) {
    const path = this.foundFiles.get(token);
    if (!path) throw new Error("that file is no longer in the search results; search again");
    if (statSync(path).size > MAX_MENTION_FILE_BYTES)
      throw new Error(`${basename(path)} is larger than 25 MB`);
    const [picked] = await this.attachFiles([{ name: basename(path), data: readFileSync(path) }]);
    return { ...picked!, path: relative(process.env.SQA_E2E_FILE_ROOT || homedir(), path) || dirname(path) };
  }

  async diagnostics() {
    return {
      appVersion: this.appVersion,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      dataDir: this.dataDir,
      migrations: appliedMigrations(this.storage.raw),
      activeRun: this.activeRunId ?? null,
      activeRuns: this.activeRunIds,
      secretsStored: (await this.credentials.list()).length,
      notices: this.notices,
    };
  }

  /** System notifications sent so far (newest last), for diagnostics and e2e; titles and bodies only. */
  readonly notices: { runId: string; title: string; body: string; shown: boolean }[] = [];

  /**
   * Tells the user through the operating system when a chat needs them (approval, sign-in, a code, a question, a page
   * dialog) or has ended, unless they are already looking at the app. Clicking it brings the app forward on that chat.
   */
  private notify(runId: string, chat: string, a: Attention) {
    const notice = attentionNotice(chat, a);
    if (!notice || !runId) return;
    const win = this.window;
    const looking = !win.isDestroyed() && win.isFocused() && !win.isMinimized();
    const shown = !looking && Notification.isSupported();
    this.notices.push({ runId, ...notice, shown });
    if (this.notices.length > 50) this.notices.splice(0, this.notices.length - 50);
    if (!shown) return;
    const n = new Notification({ title: notice.title, body: notice.body });
    n.on("click", () => {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      this.send("app:focusChat", { runId });
    });
    n.show();
  }

  private push(runId: string, update: RunUpdate) {
    this.send("run:update", { runId, update });
  }

  async dispose() {
    for (const r of this.active.values()) r.cancel();
    for (const b of this.userBrowsers.values()) b.dispose();
    this.storage.close();
  }
}
