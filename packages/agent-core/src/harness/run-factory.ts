import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserHost } from "@sqa/browser-runtime";
import { BrowserSession } from "@sqa/browser-runtime";
import { EvidenceService, VisualBaselines } from "@sqa/evidence-service";
import { briefUrls, classifyEnvironment, hostAllowed } from "@sqa/policy-engine";
import { buildReportModel, exportRegression, renderMarkdown, writeReports } from "@sqa/report-engine";
import {
  ActionMode,
  type Attachment,
  type Logger,
  type ModelProvider,
  Redactor,
  type ScopeProfile,
  sha256,
} from "@sqa/shared";
import type { CredentialStore, Repositories } from "@sqa/storage";
import { requestedReportPath } from "@sqa/test-domain";
import type { DownloadAnalyzer, FixtureResolver, KnowledgeRetriever } from "../context";
import type { Budgets } from "../guards";
import { loadRecoveryState } from "../recovery";
import { AgentRuntime, defaultScope, type HumanInterface, type RunUpdate } from "../runtime";
import { AgentSetup } from "../team";
import { createDefaultRegistry } from "../tools";
import { insideWorkspace } from "../tools/system";

export interface StartRunInput {
  repos: Repositories;
  credentials: CredentialStore;
  dataDir: string;
  projectId: string;
  environmentId: string;
  providerConfigId: string;
  providerLabel: string;
  provider: ModelProvider;
  fallbackProvider?: ModelProvider;
  system: string;
  goal: string;
  attachments?: Attachment[];
  scope?: ScopeProfile;
  host: BrowserHost;
  human: HumanInterface;
  fixtures: (ctx: {
    runId: string;
    sandboxDir: string;
    environmentKind: string;
    destinationHost: () => string;
  }) => FixtureResolver;
  knowledge: (environmentKind: string) => KnowledgeRetriever;
  downloads: DownloadAnalyzer;
  log: Logger;
  budgets?: Partial<Budgets>;
  appVersion: string;
  onUpdate?: (runId: string, u: RunUpdate) => void;
  /**
   * Resume an interrupted run instead of creating one: the record, plan, discoveries and transcript are rebuilt from
   * the event log, and the model is told whether the last data-changing action may have happened.
   */
  resumeRunId?: string;
  /**
   * Continue an ended run in the same chat: like a resume, but the model gets the user's new message (and files) and
   * a fresh step budget. With `resumeRunId` set to that run.
   */
  followUp?: { text: string; attachments?: Attachment[] };
  /** Action mode picked in the composer for this message; otherwise the run's (or the environment's) mode. */
  actionMode?: ActionMode;
  /** One agent or the QA team, picked in the composer; a resumed run keeps its own unless one is picked. */
  agents?: AgentSetup;
  /** Capture screenshots as evidence (off by default: faster); a resumed run keeps its own unless one is picked. */
  screenshots?: boolean;
  /** Folder for commands and files on the user's computer; omitted, the system tools are not offered. */
  workspace?: string;
  /** Called once the browser session exists, before the run starts (e.g. to attach the UI). */
  /** The run's browser session, with the run's redactor for anything shown outside the run (e.g. notifications). */
  onSession?: (runId: string, session: BrowserSession, redactor: Redactor) => void | Promise<void>;
  /** The user allowed another host during the run: the browser host should admit it too. */
  onHostAllowed?: (host: string) => void;
}

/** Creates the run record, browser session, evidence store and runtime. Used by the desktop app and the tests. */
export async function createRun(input: StartRunInput) {
  const project = await input.repos.projects.get(input.projectId);
  const env = await input.repos.projects.environment(input.environmentId);
  if (!project || !env || env.projectId !== project.id) throw new Error("unknown project or environment");
  const cls = classifyEnvironment(env.baseUrl, env.kind as never);
  const restore = input.resumeRunId ? await loadRecoveryState(input.repos, input.resumeRunId) : undefined;
  // A resumed run keeps the mode it ran with unless the user picked another one for this message.
  const actionMode =
    input.actionMode ??
    ActionMode.catch("auto").parse((restore ? restore.detail.actionMode : env.actionMode) ?? "auto");
  const agents = input.agents ?? AgentSetup.catch("single").parse(restore?.detail.agents ?? "single");
  const screenshots = input.screenshots ?? restore?.detail.screenshots ?? false;
  const scope =
    input.scope ?? (project.defaultScope as ScopeProfile | null) ?? defaultScope(cls.effective, actionMode);
  if (restore && (restore.detail.projectId !== project.id || restore.detail.environmentId !== env.id))
    throw new Error("the run belongs to a different project or environment");
  const run = restore
    ? restore.detail
    : await input.repos.runs.create({
        projectId: project.id,
        environmentId: env.id,
        providerConfigId: input.providerConfigId,
        providerLabel: input.providerLabel,
        goal: input.goal,
        scope,
        effectiveEnvironmentKind: cls.effective,
        actionMode,
        agents,
        screenshots,
      });
  if (input.followUp && !restore) throw new Error("a follow-up needs the run it continues");
  // An explicit mode lifts the read-only audit scope "auto" gives production, as it does for a new run.
  const restoredScope = (restore?.detail.scope as ScopeProfile | undefined) ?? scope;
  const runScope = restoredScope === "read_only_audit" && actionMode !== "auto" ? "standard" : restoredScope;
  if (restore)
    await input.repos.runs.update(run.id, {
      endedAt: null,
      failureReason: null,
      state: input.followUp ? "UNDERSTANDING_GOAL" : "RECOVERING",
      actionMode,
      agents,
      screenshots,
      scope: runScope,
      // The chat's model is whatever it last ran with.
      providerConfigId: input.providerConfigId,
      providerLabel: input.providerLabel,
    });
  const runDir = join(input.dataDir, "runs", run.id);
  const redactor = new Redactor();
  const secretRefs = Object.keys(env.credentialRefs);
  // Pre-load secret values into the redactor so they are scrubbed everywhere, including page text.
  for (const ref of Object.values(env.credentialRefs)) redactor.addSecret(await input.credentials.get(ref));
  const session = new BrowserSession({ host: input.host, downloadDir: join(runDir, "quarantine") });
  await session.start();
  await input.onSession?.(run.id, session, redactor);
  const evidence = new EvidenceService(
    join(input.dataDir, "evidence"),
    run.id,
    input.repos.runData,
    redactor,
  );
  const allowedDomains = env.allowedDomains.length
    ? [...env.allowedDomains]
    : [new URL(env.baseUrl).hostname];
  // The sites the brief names (message and attached text files) that this run may visit, checked once before planning.
  const preflightUrls = restore
    ? []
    : briefUrls([
        input.goal,
        ...(input.attachments ?? []).flatMap((a) => (a.kind === "text" ? [a.text] : [])),
      ]).filter((u) => !allowedDomains.includes("*") && hostAllowed(new URL(u).hostname, allowedDomains));
  const fixtures = input.fixtures({
    runId: run.id,
    sandboxDir: join(runDir, "sandbox"),
    environmentKind: cls.effective,
    destinationHost: () => safeHost(session.active.url),
  });
  const log = input.log.child("run", { runId: run.id });

  /**
   * The brief asked for the report at a path: the Markdown export is written there when the path is inside the run's
   * workspace (the same check as the system_* tools), and the outcome is recorded so the report and chat say it.
   */
  const saveRequestedCopy = async (runId: string) => {
    const goal = restore?.detail.goal ?? input.goal;
    const texts = [
      goal,
      ...(input.attachments ?? []).flatMap((a) => (a.kind === "text" ? [a.text] : [])),
      ...(input.followUp ? [input.followUp.text] : []),
    ];
    const wanted = requestedReportPath(texts);
    if (!wanted) return;
    let outcome: { path: string; written: boolean; error?: string };
    try {
      if (!input.workspace) throw new Error("this chat has no workspace folder");
      const full = insideWorkspace(input.workspace, wanted);
      outcome = { path: full, written: false };
      // Recorded first, so the saved copy itself says where it was saved.
      await input.repos.events.append(runId, "report_copy", { path: full, written: true });
      const md = renderMarkdown(
        buildReportModel(
          await reportInput(input.repos, runId, { appVersion: input.appVersion, allowedDomains }),
        ),
      );
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, md);
      outcome.written = true;
    } catch (error) {
      outcome = { path: wanted, written: false, error: (error as Error).message };
      await input.repos.events.append(runId, "report_copy", outcome);
    }
    input.onUpdate?.(runId, { type: "event", event: "report_copy", payload: outcome });
  };

  const generateReport = async (runId: string) => {
    const report = await reportInput(input.repos, runId, {
      appVersion: input.appVersion,
      knowledge: input.knowledge(cls.effective),
      allowedDomains,
    });
    const { run: d, assertions } = report;
    const written = writeReports(report, join(input.dataDir, "reports", runId));
    await saveRequestedCopy(runId);
    // Passed cases as a Playwright regression test, next to the reports.
    const regression = exportRegression({
      runId,
      baseUrl: env.baseUrl,
      cases: d.cases,
      steps: d.steps,
      assertions,
      evidence: d.evidence,
    });
    const specPath = join(input.dataDir, "reports", runId, "regression.spec.ts");
    writeFileSync(specPath, regression.source);
    written.files.push({ format: "playwright", path: specPath, sha256: sha256(regression.source) });
    for (const f of written.files)
      await input.repos.runData.upsertReport({
        runId,
        format: f.format,
        storagePath: f.path,
        sha256: f.sha256,
      });
    return written.files;
  };

  const runtime = new AgentRuntime({
    runId: run.id,
    projectId: project.id,
    goal: restore?.detail.goal ?? input.goal,
    attachments: input.attachments,
    scope: runScope,
    actionMode,
    agents,
    environment: {
      name: env.name,
      kind: env.kind as never,
      effectiveKind: cls.effective,
      baseUrl: env.baseUrl,
      allowedDomains,
      qaRecordPrefixes: env.qaRecordPrefixes,
    },
    provider: input.provider,
    providerLabel: input.providerLabel,
    fallbackProvider: input.fallbackProvider,
    system: input.system,
    registry: createDefaultRegistry(),
    // API and database tools are off unless the project enabled them.
    toolSettings: await input.repos.toolSettings.get(project.id),
    browser: session,
    ...(input.workspace ? { workspace: input.workspace } : {}),
    evidence,
    repos: input.repos,
    redactor,
    log,
    secret: async (ref) => {
      const key = env.credentialRefs[ref];
      return key ? input.credentials.get(key) : undefined;
    },
    secretRefs,
    fixtures,
    knowledge: input.knowledge(cls.effective),
    downloads: input.downloads,
    screenshots,
    baselines: new VisualBaselines(join(input.dataDir, "baselines", project.id)),
    human: input.human,
    budgets: input.budgets,
    onUpdate: (u) => input.onUpdate?.(run.id, u),
    generateReport,
    preflightUrls,
    ...(input.onHostAllowed ? { onHostAllowed: input.onHostAllowed } : {}),
    restore,
    ...(input.followUp && restore
      ? {
          followUp: {
            ...input.followUp,
            usage: { inputTokens: restore.detail.inputTokens, outputTokens: restore.detail.outputTokens },
          },
        }
      : {}),
  });

  return {
    run,
    runtime,
    session,
    classification: cls,
    scope,
    actionMode,
    agents,
    async dispose() {
      await session.dispose().catch(() => undefined);
    },
  };
}

function safeHost(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/**
 * Everything a report needs for one run, read from storage. Used when a run finishes and when a report is exported
 * later in another format.
 */
export async function reportInput(
  repos: Repositories,
  runId: string,
  opts: { appVersion: string; knowledge?: KnowledgeRetriever; allowedDomains?: string[] },
) {
  const d = await repos.runs.detail(runId);
  if (!d) throw new Error("unknown run");
  const [assertions, approvals, downloads, events, workflow] = await Promise.all([
    repos.runs.assertions(runId),
    repos.runs.approvals(runId),
    repos.runs.downloads(runId),
    repos.events.list(runId),
    repos.runs.workflow(runId),
  ]);
  const refs = [...new Set(d.cases.flatMap((c) => c.requirementRefs))];
  const knowledgeSources = opts.knowledge
    ? (await Promise.all(refs.map((r) => opts.knowledge!.section(r))))
        .filter((s) => s !== null)
        .map((s) => ({ ref: s.ref, title: `${s.title} — ${s.heading}` }))
    : refs.map((ref) => ({ ref, title: ref }));
  return {
    run: d,
    project: d.project,
    environment: {
      name: d.environment.name,
      baseUrl: d.environment.baseUrl,
      kind: d.environment.kind,
      allowedDomains: opts.allowedDomains ?? d.environment.allowedDomains,
    },
    suites: d.suites,
    cases: d.cases,
    steps: d.steps,
    assertions,
    evidence: d.evidence,
    discoveries: d.discoveries,
    approvals,
    downloads,
    events,
    workflow,
    knowledgeSources,
    appVersion: opts.appVersion,
  };
}
