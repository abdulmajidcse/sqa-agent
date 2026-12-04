import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, normalize, relative } from "node:path";
import {
  type ApprovalDecision,
  createRun,
  type HumanInterface,
  loadRecoveryState,
  type RunUpdate,
  reportInput,
} from "@sqa/agent-core";
import type { BrowserSession } from "@sqa/browser-runtime";
import { VisualBaselines } from "@sqa/evidence-service";
import { analyzeFile, sniff } from "@sqa/file-analysis";
import { FixtureManager } from "@sqa/fixture-manager";
import { extractDocument, KnowledgeService } from "@sqa/knowledge-service";
import {
  createProvider,
  listModels,
  PROVIDER_PRESETS,
  ProviderConfig,
  SYSTEM_PROMPT,
} from "@sqa/model-gateway";
import { isProductionLike } from "@sqa/policy-engine";
import { buildReportModel, renderDocx, renderHtml, renderMarkdown } from "@sqa/report-engine";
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
  EncryptedFileCredentialStore,
  EnvCredentialStore,
  LayeredCredentialStore,
  openStorage,
  type Repositories,
  type Storage,
} from "@sqa/storage";
import { type BaseWindow, BrowserWindow, session as electronSession } from "electron";
import { ElectronBrowserHost } from "./electron-host";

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
  userInput: ((r: { completed: boolean; note?: string }) => void) | null;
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
  private active: ActiveRun | undefined;
  private bounds = { x: 0, y: 0, width: 0, height: 0, visible: false };

  constructor(
    readonly dataDir: string,
    cipher: Cipher,
    private readonly window: BaseWindow,
    private readonly send: (channel: "run:update", payload: unknown) => void,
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
  async deleteProject(projectId: string) {
    if (this.active?.projectId === projectId)
      throw new Error("stop the running test before deleting this project");
    const project = await this.repos.projects.get(projectId);
    if (!project) throw new Error("unknown project");
    const refs = project.environments.flatMap((e) => Object.values(e.credentialRefs));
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
    return { removed: true, runs: runIds.length };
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
   * sandboxed window with JavaScript off; screenshots are inlined as data URLs so the page needs no file access.
   */
  async exportReport(runId: string, format: "pdf" | "docx" | "md") {
    const input = await reportInput(this.repos, runId, { appVersion: this.appVersion });
    if (!input.run.endedAt) throw new Error("the run has not finished yet");
    const model = buildReportModel(input);
    const name = `sqa-report-${input.project.name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60)}-${runId}`;
    if (format === "md") return { name: `${name}.md`, data: Buffer.from(renderMarkdown(model)) };
    if (format === "docx") return { name: `${name}.docx`, data: await renderDocx(model) };
    const html = renderHtml(model, (path) => this.evidenceDataUrl(runId, path), { print: true });
    const win = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, javascript: false, contextIsolation: true, nodeIntegration: false },
    });
    try {
      // Nothing in the report should load anything; a navigation away would mean an injected link was followed.
      win.webContents.on("will-navigate", (e) => e.preventDefault());
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize: "A4" });
      return { name: `${name}.pdf`, data: pdf };
    } finally {
      win.destroy();
    }
  }

  /** A screenshot as a data URL for the PDF, if it is a PNG inside the run's evidence directory; otherwise "#". */
  private evidenceDataUrl(runId: string, path: string) {
    const dir = join(this.dataDir, "evidence", runId);
    const full = normalize(join(dir, path));
    const rel = relative(dir, full);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || !full.endsWith(".png") || !existsSync(full))
      return "#";
    return `data:image/png;base64,${readFileSync(full).toString("base64")}`;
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
    return this.active?.runId;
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
    if (this.active?.providerId === id)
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

  async testProvider(id: string) {
    const cfg = await this.providerConfig(id);
    const key = cfg.apiKeyRef ? await this.credentials.get(cfg.apiKeyRef) : undefined;
    return createProvider(cfg, key).testConnection();
  }

  setBrowserBounds(b: { x: number; y: number; width: number; height: number; visible: boolean }) {
    this.bounds = b;
    this.active?.host.setBounds(b, b.visible);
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
    environmentId: string;
    providerId: string;
    /** Model picked in the composer for this run; the provider's saved model otherwise. */
    model?: string;
    goal: string;
    /** Tokens from `attachFiles`. */
    attachments?: string[];
    /** Project knowledge documents mentioned with `@`. */
    mentions?: string[];
    scope?: ScopeProfile;
    resumeRunId?: string;
  }) {
    if (this.active) throw new Error("a run is already in progress");
    const attachments = await this.collectAttachments(
      input.projectId,
      input.attachments ?? [],
      input.mentions ?? [],
    );
    for (const token of input.attachments ?? []) this.pendingAttachments.delete(token);
    const env = await this.repos.projects.environment(input.environmentId);
    if (!env || env.projectId !== input.projectId) throw new Error("unknown environment");
    const saved = await this.providerConfig(input.providerId);
    const cfg = input.model ? { ...saved, model: input.model } : saved;
    const apiKey = cfg.apiKeyRef ? await this.credentials.get(cfg.apiKeyRef) : undefined;
    if (cfg.type !== "mock" && cfg.apiKeyRef && !apiKey)
      throw new Error(`no secret stored for ${cfg.apiKeyRef}`);
    const provider = createProvider(cfg, apiKey);
    const allowed = env.allowedDomains.length ? env.allowedDomains : [new URL(env.baseUrl).hostname];
    const host = new ElectronBrowserHost({
      window: this.window,
      partition: `persist:project-${input.projectId}`,
      allowedHost: (h) => allowed.some((d) => h === d || h.endsWith(`.${d}`)),
      onBlockedNavigation: (url) => {
        this.push(runIdRef.id, { type: "event", event: "navigation_blocked", payload: { url } });
        // Recorded in the run's audit log too, not only shown in the UI.
        if (runIdRef.id)
          void this.repos.events.append(runIdRef.id, "navigation_blocked", { url }).catch(() => undefined);
      },
    });
    host.setBounds(this.bounds, this.bounds.visible);
    const runIdRef = { id: "" };
    const approvals = new Map<string, (d: ApprovalDecision) => void>();
    const state: Partial<ActiveRun> = { approvals, userInput: null, host };
    const human: HumanInterface = {
      approve: (request) => new Promise((resolve) => approvals.set(request.id, resolve)),
      userInput: async (request) => {
        // The user takes over the same browser view; the agent's actions are rejected until they return control.
        await state.session?.setController("user");
        this.push(runIdRef.id, { type: "controller", controller: "user" });
        this.push(runIdRef.id, { type: "event", event: "takeover", payload: { kind: request.kind } });
        return new Promise((resolve) => {
          state.userInput = resolve;
        });
      },
    };
    const r = await createRun({
      repos: this.repos,
      credentials: this.credentials,
      dataDir: this.dataDir,
      projectId: input.projectId,
      environmentId: input.environmentId,
      providerConfigId: cfg.id,
      providerLabel: `${cfg.displayName} (${cfg.model})`,
      provider,
      system: SYSTEM_PROMPT,
      goal: input.goal,
      attachments,
      scope: input.scope,
      resumeRunId: input.resumeRunId,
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
      onSession: (id, session) => {
        session.on((e) => {
          if (e.type === "tabs") this.push(id, { type: "event", event: "tabs", payload: { tabs: e.tabs } });
          else if (e.type === "navigated")
            this.push(id, { type: "event", event: "navigated", payload: { url: e.url } });
        });
      },
    });
    runIdRef.id = r.run.id;
    Object.assign(state, {
      runId: r.run.id,
      projectId: input.projectId,
      providerId: cfg.id,
      session: r.session,
      cancel: () => r.runtime.cancel(),
    });
    this.active = state as ActiveRun;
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
        this.active = undefined;
        this.push(r.run.id, { type: "event", event: "run_finished", payload: {} });
      });
    return {
      runId: r.run.id,
      scope: r.scope,
      effectiveEnvironment: r.classification.effective,
      productionLike: isProductionLike(r.classification.effective),
    };
  }

  cancelRun(runId: string) {
    if (this.active?.runId !== runId) throw new Error("run is not active");
    this.active.userInput?.({ completed: false, note: "cancelled" });
    for (const resolve of this.active.approvals.values()) resolve("reject");
    this.active.cancel();
  }

  decideApproval(approvalId: string, decision: ApprovalDecision) {
    const resolve = this.active?.approvals.get(approvalId);
    if (!resolve) throw new Error("no pending approval with that id");
    this.active!.approvals.delete(approvalId);
    if (decision === "take_control") {
      void this.active!.session.setController("user");
      this.push(this.active!.runId, { type: "controller", controller: "user" });
    }
    resolve(decision);
  }

  returnControl(runId: string, completed: boolean, note?: string) {
    if (this.active?.runId !== runId) throw new Error("run is not active");
    const resolve = this.active.userInput;
    if (!resolve) throw new Error("the agent is not waiting for the user");
    this.active.userInput = null;
    resolve({ completed, note });
  }

  async diagnostics() {
    return {
      appVersion: this.appVersion,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      dataDir: this.dataDir,
      migrations: appliedMigrations(this.storage.raw),
      activeRun: this.active?.runId ?? null,
      secretsStored: (await this.credentials.list()).length,
    };
  }

  private push(runId: string, update: RunUpdate) {
    this.send("run:update", { runId, update });
  }

  async dispose() {
    this.active?.cancel();
    this.storage.close();
  }
}
