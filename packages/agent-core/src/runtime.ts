import type { BrowserSession } from "@sqa/browser-runtime";
import type { EvidenceService } from "@sqa/evidence-service";
import { renderContext } from "@sqa/model-gateway";
import {
  decide,
  decideRequest,
  effectiveRisk,
  guardActive,
  hostAllowed,
  isProductionLike,
  type PolicyDecision,
} from "@sqa/policy-engine";
import {
  type ActionMode,
  type AgentContext,
  type AgentMessage,
  AgentResponse,
  type AgentState,
  type Attachment,
  type Controller,
  type EnvironmentKind,
  type Logger,
  type ModelProvider,
  newId,
  type Redactor,
  type ScopeProfile,
  type ToolCall,
  type ToolResult,
} from "@sqa/shared";
import type { Repositories } from "@sqa/storage";
import { type DiscoveryRecord, TestPlan } from "@sqa/test-domain";
import type { AnyTool, ToolRegistry } from "@sqa/tool-registry";
import type { DownloadAnalyzer, FixtureResolver, KnowledgeRetriever, ToolContext } from "./context";
import { actionKey, type Budgets, DEFAULT_BUDGETS, LoopDetector } from "./guards";
import { StateMachine, stateForTool } from "./state-machine";
import { apiRisk } from "./tools/api";

const MAX_MEMORIES = 40;

export interface ApprovalRequest {
  id: string;
  tool: string;
  requestedAction: string;
  targetDomain: string;
  targetRecord: string | null;
  environment: EnvironmentKind;
  expectedEffect: string;
  risk: string;
  reason: string;
}
export type ApprovalDecision = "allow_once" | "reject" | "take_control";

export interface UserInputRequest {
  id: string;
  kind: string;
  prompt: string;
}

/** The desktop app (or a test) implements this to answer the agent's questions. */
export interface HumanInterface {
  approve(request: ApprovalRequest): Promise<ApprovalDecision>;
  /** Resolves when the user returns control or answers. */
  userInput(request: UserInputRequest): Promise<{ completed: boolean; note?: string }>;
}

export type RunUpdate =
  | { type: "state"; state: AgentState }
  | { type: "controller"; controller: Controller }
  | { type: "message"; role: "assistant" | "system"; text: string }
  | {
      type: "tool";
      stepId: string;
      seq: number;
      tool: string;
      /** Accessible name of the element acted on, when there is one. */
      target?: string;
      args: unknown;
      reason?: string;
      status: "running" | "ok" | "error" | "denied";
      error?: string;
      durationMs?: number;
      caseId: string | null;
    }
  | { type: "approval"; request: ApprovalRequest | null }
  | { type: "user_input"; request: UserInputRequest | null }
  | { type: "plan" }
  | { type: "usage"; inputTokens: number; outputTokens: number; steps: number }
  | { type: "event"; event: string; payload: unknown };

export interface RunOptions {
  runId: string;
  projectId: string;
  goal: string;
  /** Files and images sent with the goal (the first user message). */
  attachments?: Attachment[];
  scope: ScopeProfile;
  /** What the user allows the agent to do; "auto" decides from the environment. */
  actionMode?: ActionMode;
  environment: ToolContext["environment"];
  provider: ModelProvider;
  providerLabel: string;
  fallbackProvider?: ModelProvider;
  system: string;
  registry: ToolRegistry<ToolContext>;
  toolSettings?: { enabled?: string[]; disabled?: string[] };
  browser: BrowserSession;
  evidence: EvidenceService;
  repos: Repositories;
  redactor: Redactor;
  log: Logger;
  secret(ref: string): Promise<string | undefined>;
  secretRefs: string[];
  fixtures: FixtureResolver;
  knowledge: KnowledgeRetriever;
  downloads: DownloadAnalyzer;
  baselines?: import("@sqa/evidence-service").VisualBaselines;
  human: HumanInterface;
  budgets?: Partial<Budgets>;
  onUpdate?: (u: RunUpdate) => void;
  /** Called after tests have been closed, to write reports. Returns report paths. */
  generateReport(runId: string): Promise<{ format: string; path: string }[]>;
  /** For recovery: messages and plan restored from the event log. */
  restore?: {
    messages: AgentMessage[];
    plan: TestPlan;
    discoveries: DiscoveryRecord[];
    stepSeq: number;
    unresolvedMutation?: { tool: string; args: unknown };
  };
}

/**
 * Redacts a transcript for the event log. Image bytes are kept as they are: they are not text, and a short secret
 * could match inside base64 by chance and corrupt the image a resumed run sends again.
 */
function redactTranscript(redactor: Redactor, messages: AgentMessage[]): AgentMessage[] {
  return messages.map((m) => {
    if (m.role !== "user" || !m.attachments?.length) return redactor.value(m);
    const { attachments, ...rest } = m;
    return {
      ...redactor.value(rest),
      attachments: attachments.map((a) =>
        a.kind === "image" ? { ...a, name: redactor.text(a.name) } : redactor.value(a),
      ),
    };
  });
}

const OBSERVATION_RESULT_LIMIT = 6;
/**
 * Older observations are trimmed in batches, not one per turn: every trim edits history, which restarts the prompt
 * cache from that point (and on some models invalidates earlier reasoning), so it should happen rarely.
 */
const OBSERVATION_TRIM_AT = 12;
/**
 * History freezes a run state onto every message. A full copy each turn makes history grow by the whole state per turn,
 * so after a full copy the next few messages carry only the lines that changed.
 */
const FULL_STATE_EVERY = 8;

/**
 * The agent runtime: one instance per run. It owns the loop, enforces every rule and persists every decision. The
 * model only proposes; nothing it says is executed unless it is a registered tool call that passes validation,
 * policy and (when needed) the user's approval.
 */
export class AgentRuntime {
  readonly machine = new StateMachine();
  private readonly budgets: Budgets;
  private readonly loop: LoopDetector;
  private readonly plan: TestPlan;
  private readonly discoveries = new Map<string, DiscoveryRecord & { detail: string; url?: string | null }>();
  private messages: AgentMessage[];
  private stepSeq: number;
  private readonly caseSteps = new Map<string, number>();
  private readonly names = new Map<string, string>();
  private consecutiveFailures = 0;
  private modelTurns = 0;
  private inputTokens = 0;
  /** Messages already written to the event log as `transcript` checkpoints. */
  private checkpointed = 0;
  /** The last run state rendered into history, and how many change-only states followed it. */
  private frozenState: { lines: Set<string>; deltas: number } | undefined;
  private outputTokens = 0;
  private readonly abort = new AbortController();
  private readonly startedAt = Date.now();
  private fixtureSummaries: AgentContext["fixtures"] = [];
  private memories: NonNullable<AgentContext["memories"]> = [];
  private mutationWindow = false;
  private userInControl = false;
  private loginWindow = false;
  private readonly approvedOnce = new Set<string>();
  private readonly deniedKeys = new Map<string, string>();
  private ctx!: ToolContext;
  private provider: ModelProvider;
  private usedFallback = false;
  private pendingUser: ((r: { completed: boolean; note?: string }) => void) | null = null;

  constructor(private readonly o: RunOptions) {
    this.budgets = { ...DEFAULT_BUDGETS, ...o.budgets };
    this.loop = new LoopDetector(this.budgets.maxIdenticalActions);
    this.plan = o.restore?.plan ?? new TestPlan();
    for (const d of o.restore?.discoveries ?? []) this.discoveries.set(d.id, { ...d, detail: "" });
    this.messages = o.restore?.messages ?? [
      {
        role: "user",
        content: o.redactor.text(o.goal),
        ...(o.attachments?.length
          ? {
              attachments: o.attachments.map((a) =>
                a.kind === "text" ? { ...a, text: o.redactor.text(a.text) } : a,
              ),
            }
          : {}),
      },
    ];
    this.stepSeq = o.restore?.stepSeq ?? 0;
    this.checkpointed = o.restore ? this.messages.length : 0;
    this.provider = o.provider;
    this.machine.on((_from, to) => {
      void this.persistState(to);
      o.onUpdate?.({ type: "state", state: to });
    });
  }

  get state() {
    return this.machine.state;
  }

  cancel(reason = "cancelled by user") {
    this.abort.abort(reason);
    this.pendingUser?.({ completed: false, note: reason });
  }

  private update(u: RunUpdate) {
    this.o.onUpdate?.(u);
  }

  private async event(type: string, payload: unknown) {
    const redacted = this.o.redactor.value(payload);
    await this.o.repos.events.append(this.o.runId, type, redacted);
    this.update({ type: "event", event: type, payload: redacted });
  }

  private async persistState(state: AgentState) {
    await this.o.repos.runs.update(this.o.runId, { state });
    await this.event("state", { state });
  }

  private buildContext(): ToolContext {
    return {
      runId: this.o.runId,
      projectId: this.o.projectId,
      environment: this.o.environment,
      browser: this.o.browser,
      plan: this.plan,
      discoveries: this.discoveries,
      evidence: this.o.evidence,
      repos: this.o.repos,
      redactor: this.o.redactor,
      log: this.o.log,
      secret: this.o.secret,
      secretRefs: this.o.secretRefs,
      fixtures: this.o.fixtures,
      knowledge: this.o.knowledge,
      downloads: this.o.downloads,
      baselines: this.o.baselines,
      human: { requestUserInput: (r) => this.askUser(r.kind, r.prompt) },
      step: { id: "", caseId: null, seq: 0 },
      emit: (type, payload) => this.event(type, payload).then(() => this.update({ type: "plan" })),
      stepsForCase: (id) => this.caseSteps.get(id) ?? 0,
      persistCase: async (id) => {
        const c = this.plan.getCase(id);
        const { id: _, suiteId: __, ...rest } = c;
        await this.o.repos.runData.updateCase(id, rest);
        this.update({ type: "plan" });
      },
      lastObservedName: (id) => this.names.get(id),
      rememberObservation: (els) => {
        this.names.clear();
        for (const e of els) this.names.set(e.id, e.name);
      },
      finishRequested: false,
      completeRequested: null,
    };
  }

  /** Request guard for production-like environments: blocks non-GET requests outside approved windows. */
  private installNetworkGuard() {
    const env = this.o.environment;
    if (!guardActive(this.o.actionMode, env.effectiveKind)) return this.o.browser.setGuard(undefined);
    return this.o.browser.setGuard((req) => {
      const d = decideRequest(req, {
        mode: this.o.actionMode,
        environment: env.effectiveKind,
        allowedDomains: env.allowedDomains,
        mutationWindowOpen: this.mutationWindow,
        loginWindowOpen: this.loginWindow,
        userInControl: this.userInControl,
      });
      if (d.block) void this.event("network_blocked", { method: req.method, url: req.url, reason: d.reason });
      return d;
    });
  }

  private agentContext(): AgentContext {
    const env = this.o.environment;
    const p = this.plan;
    return {
      goal: this.o.goal,
      targetUrl: env.baseUrl,
      environment: { name: env.name, kind: env.kind, effectiveKind: env.effectiveKind },
      scope: this.o.scope,
      agentState: this.machine.state,
      policySummary: policySummary(env.effectiveKind, this.o.scope, env.allowedDomains, this.o.actionMode),
      secretRefs: this.o.secretRefs,
      fixtures: this.fixtureSummaries,
      plan: {
        suites: [...p.suites.values()].map((s) => ({ id: s.id, title: s.title })),
        cases: [...p.cases.values()].map((c) => ({
          id: c.id,
          suiteId: c.suiteId,
          title: c.title,
          state: c.status ? "done" : c.startedAt ? "running" : "planned",
          status: c.status ?? undefined,
          dependsOn: c.dependsOn,
        })),
        currentCaseId: p.currentCaseId,
      },
      discoveries: [...this.discoveries.values()].map((d) => ({ id: d.id, kind: d.kind, title: d.title })),
      knowledge: [],
      memories: this.memories,
      stepCount: this.stepSeq,
      remainingSteps: Math.max(0, this.budgets.maxSteps - this.stepSeq),
    };
  }

  /** Runs to a terminal state. Never throws; failures become the FAILED state with a reason. */
  async run(): Promise<AgentState> {
    this.ctx = this.buildContext();
    try {
      await this.installNetworkGuard();
      const fixtures = await this.o.fixtures.list();
      this.fixtureSummaries = fixtures.map((f) => ({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        purpose: f.purpose,
      }));
      // Only memories the user confirmed are given to the model, redacted like everything else it reads.
      this.memories = (await this.o.repos.memory.list(this.o.projectId))
        .filter((m) => m.confirmed)
        .slice(0, MAX_MEMORIES)
        .map((m) => ({ type: m.type, key: m.key, value: this.o.redactor.text(m.value) }));
      if (this.o.restore) {
        this.machine.to("UNDERSTANDING_GOAL");
        this.machine.to("CLASSIFYING_ENVIRONMENT");
        this.machine.to("LOADING_PROJECT_KNOWLEDGE");
        this.machine.to("DISCOVERING");
        this.machine.to("RECOVERING");
        await this.event("recovered", { steps: this.stepSeq });
        if (this.o.restore.unresolvedMutation) {
          // A data-changing action may or may not have happened before the crash. Never repeat it automatically.
          this.messages.push({
            role: "user",
            content: `The application restarted. The last action (${this.o.restore.unresolvedMutation.tool}) may or may not have taken effect. Do not repeat it; inspect the page to find out what happened.`,
          });
        } else
          this.messages.push({
            role: "user",
            content: "The application restarted. Inspect the page and continue.",
          });
      } else {
        this.machine.to("UNDERSTANDING_GOAL");
        await this.event("run_started", {
          goal: this.o.goal,
          scope: this.o.scope,
          provider: this.o.providerLabel,
        });
        this.machine.to("CLASSIFYING_ENVIRONMENT");
        await this.event("environment_classified", {
          declared: this.o.environment.kind,
          effective: this.o.environment.effectiveKind,
          allowedDomains: this.o.environment.allowedDomains,
        });
        this.machine.to("LOADING_PROJECT_KNOWLEDGE");
        const hits = await this.o.knowledge.search(this.o.goal, 5).catch(() => []);
        if (hits.length) {
          this.messages.push({
            role: "user",
            content: `Approved project knowledge that may be relevant (cite refs in requirementRefs):\n${hits.map((h) => `[${h.ref}] ${h.title} — ${h.heading}: ${h.excerpt}`).join("\n")}`,
          });
          await this.event("knowledge_loaded", { refs: hits.map((h) => h.ref) });
        }
        if (fixtures.length)
          this.messages.push({
            role: "user",
            content: `Upload fixtures available: ${fixtures.map((f) => `${f.id} (${f.name}, ${f.mimeType}: ${f.purpose})`).join("; ")}`,
          });
        this.machine.to("DISCOVERING");
      }
      await this.loopUntilDone();
    } catch (error) {
      if (this.abort.signal.aborted) {
        await this.finishCancelled();
      } else {
        const message = (error as Error).message;
        this.o.log.error("run failed", { runId: this.o.runId, error: message });
        await this.event("run_failed", { error: message });
        await this.closeAndReport(`run failed: ${message}`, "FAILED", message);
      }
    }
    return this.machine.state;
  }

  private async finishCancelled() {
    await this.event("run_cancelled", {});
    await this.closeAndReport("run was cancelled before this case ran", "CANCELLED");
  }

  private async loopUntilDone() {
    const offered = this.o.registry.available(this.o.environment.effectiveKind, this.o.toolSettings);
    const offeredNames = new Set(offered.map((t) => t.name));
    const toolDefs = this.o.registry.definitionsForModel(offered);

    while (!this.machine.terminal) {
      if (this.abort.signal.aborted) throw new Error("cancelled");
      const budget = this.budgetExceeded();
      if (budget) {
        await this.event("budget_exceeded", { reason: budget });
        this.update({ type: "message", role: "system", text: `Stopping: ${budget}.` });
        return this.closeAndReport(`not run: ${budget}`, "COMPLETED", undefined, `Stopped early: ${budget}.`);
      }

      const response = await this.callModel(toolDefs);
      this.modelTurns++;
      if (response.usage) {
        this.inputTokens += response.usage.inputTokens;
        this.outputTokens += response.usage.outputTokens;
      }
      this.update({
        type: "usage",
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        steps: this.stepSeq,
      });
      await this.event("model_response", {
        type: response.type,
        providerRequestId: response.providerRequestId,
        usage: response.usage,
      });

      switch (response.type) {
        case "assistant_message":
          this.messages.push({ role: "assistant", text: response.text, replay: response.replay });
          this.update({ type: "message", role: "assistant", text: this.o.redactor.text(response.text) });
          this.messages.push({
            role: "user",
            content: "Continue by calling a tool. Call test_finish and control_complete when done.",
          });
          this.consecutiveFailures++;
          if (this.consecutiveFailures >= this.budgets.maxConsecutiveFailures)
            return this.closeAndReport(
              "not run: agent stopped calling tools",
              "COMPLETED",
              undefined,
              "Stopped: the model stopped making progress.",
            );
          break;
        case "completion":
          this.messages.push({ role: "assistant", text: response.summary, replay: response.replay });
          return this.closeAndReport(
            "not run before the agent completed",
            "COMPLETED",
            undefined,
            response.summary,
          );
        case "error":
          this.messages.push({
            role: "user",
            content: `Your previous response could not be used: ${response.message}. Continue with a tool call.`,
          });
          this.consecutiveFailures++;
          if (!response.retryable || this.consecutiveFailures >= this.budgets.maxConsecutiveFailures) {
            await this.event("provider_error", { message: response.message });
            return this.closeAndReport(`not run: ${response.message}`, "FAILED", response.message);
          }
          break;
        case "approval_request":
        case "user_input_request":
        case "test_plan_update":
          // Providers in this app express these as tool calls; accept them by mapping to the equivalent tool.
          this.messages.push({
            role: "user",
            content: "Use the control_* and test_* tools for approvals, user input and plan updates.",
          });
          break;
        case "tool_calls": {
          if (response.text)
            this.update({ type: "message", role: "assistant", text: this.o.redactor.text(response.text) });
          this.messages.push({
            role: "assistant",
            text: response.text,
            toolCalls: response.calls,
            replay: response.replay,
          });
          const results: ToolResult[] = [];
          for (const call of response.calls) {
            if (this.abort.signal.aborted) {
              results.push({ callId: call.id, name: call.name, ok: false, error: "run cancelled" });
              continue;
            }
            results.push(await this.executeCall(call, offeredNames));
            if (this.ctx.completeRequested) break;
          }
          // Every call must get a result, even ones skipped after control_complete.
          for (const call of response.calls)
            if (!results.find((r) => r.callId === call.id))
              results.push({
                callId: call.id,
                name: call.name,
                ok: false,
                error: "not executed: run completing",
              });
          this.messages.push({ role: "tool", results: this.trimResults(results) });
          if (this.ctx.completeRequested) {
            return this.closeAndReport(
              "not run before the agent completed",
              "COMPLETED",
              undefined,
              this.ctx.completeRequested.summary,
            );
          }
          break;
        }
      }
    }
  }

  /** Keeps only the latest few full observations in history to bound context size. */
  private trimResults(results: ToolResult[]): ToolResult[] {
    const all = this.messages.filter((m): m is Extract<AgentMessage, { role: "tool" }> => m.role === "tool");
    const isFull = (r: ToolResult) => {
      const o = (r.output as { observation?: { elements?: unknown } } | undefined)?.observation;
      return !!o && o.elements !== undefined;
    };
    const full = all.reduce((n, m) => n + m.results.filter(isFull).length, 0);
    if (full + results.filter(isFull).length <= OBSERVATION_TRIM_AT) return results;
    let seen = results.filter(isFull).length;
    for (let i = all.length - 1; i >= 0; i--) {
      for (const r of all[i]!.results) {
        const out = r.output as { observation?: unknown } | undefined;
        if (isFull(r) && ++seen > OBSERVATION_RESULT_LIMIT) {
          const obs = out!.observation as { url?: string; title?: string };
          r.output = {
            ...out,
            observation: {
              url: obs.url,
              title: obs.title,
              note: "older observation omitted; inspect again for current ids",
            },
          };
        }
      }
    }
    return results;
  }

  /** Full run state now and then; otherwise only the lines that differ from the previous frozen state. */
  private freezeState(context: AgentContext): string {
    const full = renderContext(context);
    const lines = full.split("\n");
    const prev = this.frozenState;
    if (!prev || prev.deltas + 1 >= FULL_STATE_EVERY) {
      this.frozenState = { lines: new Set(lines), deltas: 0 };
      return full;
    }
    const now = new Set(lines);
    const added = lines.filter((l) => !prev.lines.has(l));
    const removed = [...prev.lines].filter((l) => !now.has(l));
    this.frozenState = { lines: now, deltas: prev.deltas + 1 };
    if (!added.length && !removed.length) return "Run state unchanged.";
    return [
      "Changes since the previous run state (unchanged lines omitted):",
      ...added,
      ...(removed.length ? ["No longer current:", ...removed.map((l) => `- ${l.trim()}`)] : []),
    ].join("\n");
  }

  private budgetExceeded(): string | undefined {
    const b = this.budgets;
    if (this.stepSeq >= b.maxSteps) return `step limit of ${b.maxSteps} reached`;
    if (this.modelTurns >= b.maxModelTurns) return `model turn limit of ${b.maxModelTurns} reached`;
    if (this.inputTokens >= b.maxInputTokens) return "input token budget exhausted";
    if (this.outputTokens >= b.maxOutputTokens) return "output token budget exhausted";
    if (Date.now() - this.startedAt > b.maxRunMs) return "run time limit reached";
    if (this.consecutiveFailures >= b.maxConsecutiveFailures)
      return `${this.consecutiveFailures} consecutive failures`;
    return undefined;
  }

  private async callModel(
    tools: ReturnType<ToolRegistry<ToolContext>["definitionsForModel"]>,
  ): Promise<AgentResponse> {
    const context = this.agentContext();
    // Freeze the run state onto the newest message once; earlier messages keep theirs, so history stays append-only.
    const last = this.messages.at(-1);
    if (last && last.role !== "assistant" && last.context === undefined)
      last.context = this.freezeState(context);
    // Checkpoint new messages so a crashed run can resume with the same history. Not sent to the UI.
    if (this.messages.length > this.checkpointed) {
      await this.o.repos.events.append(this.o.runId, "transcript", {
        messages: redactTranscript(this.o.redactor, this.messages.slice(this.checkpointed)),
      });
      this.checkpointed = this.messages.length;
    }
    let attempt = 0;
    for (;;) {
      const requestId = newId("req");
      const timeout = AbortSignal.timeout(this.budgets.modelTimeoutMs);
      const signal = AbortSignal.any([this.abort.signal, timeout]);
      const started = Date.now();
      try {
        const raw = await this.provider.createResponse({
          requestId,
          runId: this.o.runId,
          system: this.o.system,
          messages: this.messages,
          tools,
          context,
          maxOutputTokens: 32_000,
          signal,
        });
        const parsed = AgentResponse.safeParse(raw);
        this.o.log.info("model response", {
          runId: this.o.runId,
          providerRequestId: raw?.providerRequestId,
          durationMs: Date.now() - started,
          result: parsed.success ? parsed.data.type : "invalid",
          retryCount: attempt,
        });
        if (!parsed.success)
          return { type: "error", message: "the provider returned a malformed response", retryable: true };
        return parsed.data;
      } catch (error) {
        if (this.abort.signal.aborted) throw error;
        const e = error as Error & { retryable?: boolean; kind?: string };
        const retryable = e.retryable ?? timeout.aborted;
        this.o.log.warn("model request failed", {
          runId: this.o.runId,
          error: e.message,
          retryCount: attempt,
          errorClassification: e.kind,
        });
        await this.event("provider_failure", { message: e.message, kind: e.kind, attempt });
        if (retryable && attempt < this.budgets.maxProviderRetries) {
          attempt++;
          await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 10_000)));
          continue;
        }
        if (this.o.fallbackProvider && !this.usedFallback) {
          this.usedFallback = true;
          this.provider = this.o.fallbackProvider;
          await this.event("provider_fallback", { reason: e.message });
          this.update({
            type: "message",
            role: "system",
            text: `Primary model provider failed (${e.message}); switched to the fallback provider.`,
          });
          attempt = 0;
          continue;
        }
        throw new Error(`model provider failed: ${e.message}`);
      }
    }
  }

  private async describeTarget(tool: AnyTool<ToolContext>, args: Record<string, unknown>) {
    const tab = this.o.browser.active;
    let host = "";
    try {
      host = new URL(typeof args.url === "string" ? args.url : tab.url).hostname;
    } catch {}
    const elementId = typeof args.elementId === "string" ? args.elementId : undefined;
    const d = elementId ? await tab.describe(elementId).catch(() => null) : null;
    let targetHost = host;
    if (d?.href && tool.name === "browser_click") {
      try {
        targetHost = new URL(d.href).hostname;
      } catch {}
    }
    const label = d?.name ?? (elementId ? this.names.get(elementId) : undefined);
    const ownedTestRecord = this.o.environment.qaRecordPrefixes.some(
      (p) => p && (tab.title.includes(p) || (label ?? "").includes(p)),
    );
    return { host: targetHost, label, describe: d, ownedTestRecord };
  }

  private async executeCall(call: ToolCall, offered: Set<string>): Promise<ToolResult> {
    const validated = this.o.registry.validate(call, offered);
    if (!validated.ok) {
      this.consecutiveFailures++;
      await this.event("tool_rejected", {
        callId: call.id,
        name: call.name,
        error: validated.error,
        arguments: call.arguments,
      });
      this.update({
        type: "message",
        role: "system",
        text: `Rejected tool call ${call.name}: ${validated.error}`,
      });
      return { callId: call.id, name: call.name, ok: false, error: validated.error };
    }
    const { tool } = validated;
    const args = validated.input as Record<string, unknown>;
    const url = this.o.browser.active.url;
    const key = actionKey(tool.name, args, url);
    const loopReason =
      tool.category === "browser" || tool.category === "file" ? this.loop.check(key) : undefined;
    if (loopReason) {
      this.consecutiveFailures++;
      await this.event("loop_detected", { tool: tool.name, reason: loopReason });
      return {
        callId: call.id,
        name: call.name,
        ok: false,
        error: `loop detected: ${loopReason}. Try something different or record a result.`,
      };
    }

    // Policy.
    const target = await this.describeTarget(tool, args);
    const risk = effectiveRisk({
      tool: tool.name,
      // API calls are read-only only for GET/HEAD; other methods take the mutation path through policy.
      risk: tool.name === "api_request" ? apiRisk(String(args.method ?? "GET")) : tool.risk,
      targetLabel: target.label,
      submitsForm: target.describe?.submitsForm ?? undefined,
    });
    const isAuth = !!target.describe?.authForm;
    let policy: PolicyDecision =
      tool.approval === "never"
        ? { decision: "allow", reason: "no effect on the target", rule: "tool.no_effect" }
        : tool.approval === "always"
          ? { decision: "require_approval", reason: "this tool always asks", rule: "tool.always" }
          : decide(
              {
                tool: tool.name,
                risk: isAuth && risk === "mutate" ? "auth" : risk,
                targetHost: target.host || undefined,
                targetLabel: target.label,
                submitsForm: target.describe?.submitsForm ?? undefined,
                ownedTestRecord: target.ownedTestRecord,
              },
              {
                environment: this.o.environment.effectiveKind,
                allowedDomains: this.o.environment.allowedDomains,
                disabledTools: this.o.toolSettings?.disabled,
                mode: this.o.actionMode,
              },
            );
    if (
      tool.name === "browser_open" &&
      typeof args.url === "string" &&
      !hostAllowed(safeHost(args.url), this.o.environment.allowedDomains)
    )
      policy = {
        decision: "deny",
        reason: `${safeHost(args.url)} is not in the environment's allowed domains`,
        rule: "domain.not_allowed",
      };
    if (
      this.o.scope === "read_only_audit" &&
      ["mutate", "upload", "destructive", "external"].includes(risk) &&
      !isAuth
    )
      policy = {
        decision: "deny",
        reason: "read-only audit scope: actions that change data are not executed",
        rule: "scope.read_only",
      };
    const priorDenial = this.deniedKeys.get(`${tool.name}|${target.label ?? ""}|${target.host}`);
    if (priorDenial) policy = { decision: "deny", reason: priorDenial, rule: "previously_denied" };

    const stepId = newId("step");
    const seq = ++this.stepSeq;
    const caseId = this.plan.currentCaseId ?? null;
    this.ctx.step = { id: stepId, caseId, seq };
    const redactedArgs = this.o.redactor.value(
      args.value !== undefined && target.describe?.sensitive ? { ...args, value: "[REDACTED]" } : args,
    );
    await this.o.repos.runData.insertStep({
      id: stepId,
      runId: this.o.runId,
      caseId,
      seq,
      tool: tool.name,
      // Role and name let a passed case be exported as a regression test with accessible locators.
      arguments: {
        ...redactedArgs,
        targetName: target.label,
        targetRole: target.describe?.role,
        targetInputType: target.describe?.inputType,
      },
      reason: call.reason ? this.o.redactor.text(call.reason) : null,
      actionKey: key,
      risk,
      policyDecision: policy.decision,
      urlBefore: url,
    });
    await this.event("policy_decision", {
      stepId,
      tool: tool.name,
      risk,
      decision: policy.decision,
      rule: policy.rule,
      reason: policy.reason,
      target: target.label,
      host: target.host,
    });

    if (policy.decision === "deny") {
      this.deniedKeys.set(`${tool.name}|${target.label ?? ""}|${target.host}`, policy.reason);
      await this.o.repos.runData.updateStep(stepId, {
        ok: false,
        error: `denied by policy: ${policy.reason}`,
      });
      this.update({
        type: "tool",
        stepId,
        seq,
        tool: tool.name,
        target: target.label ?? undefined,
        args: redactedArgs,
        reason: call.reason,
        status: "denied",
        error: policy.reason,
        caseId,
      });
      return {
        callId: call.id,
        name: call.name,
        ok: false,
        error: `denied by policy (${policy.rule}): ${policy.reason}. Do not retry; record affected cases as SKIPPED with skipBasis "policy".`,
      };
    }

    if (policy.decision === "require_approval" && !this.approvedOnce.has(key)) {
      const decision = await this.requestApproval(stepId, tool, args, target, risk, policy, call.reason);
      if (decision !== "allow_once") {
        const msg =
          decision === "take_control"
            ? "the user took control instead of approving; inspect the page to see what they did"
            : "rejected by the user";
        if (decision === "reject")
          this.deniedKeys.set(`${tool.name}|${target.label ?? ""}|${target.host}`, "rejected by the user");
        await this.o.repos.runData.updateStep(stepId, { ok: false, error: msg });
        this.update({
          type: "tool",
          stepId,
          seq,
          tool: tool.name,
          target: target.label ?? undefined,
          args: redactedArgs,
          status: "denied",
          error: msg,
          caseId,
        });
        return { callId: call.id, name: call.name, ok: false, error: `${msg}. Do not retry this action.` };
      }
    }

    // Mutation windows: only an approved or permitted action may send non-GET requests in production.
    const opensWindow =
      policy.decision !== "allow" ||
      (["mutate", "upload"].includes(risk) &&
        !guardActive(this.o.actionMode, this.o.environment.effectiveKind));
    this.mutationWindow = opensWindow;
    this.loginWindow = isAuth;
    this.loop.record(key);
    this.machine.to(stateForTool(tool.name, this.plan.cases.size > 0));
    this.update({
      type: "tool",
      stepId,
      seq,
      tool: tool.name,
      target: target.label ?? undefined,
      args: redactedArgs,
      reason: call.reason,
      status: "running",
      caseId,
    });
    const started = Date.now();
    try {
      const output = await this.o.registry.execute(tool, args, this.ctx);
      const durationMs = Date.now() - started;
      if (caseId && (tool.category === "browser" || tool.category === "file"))
        this.caseSteps.set(caseId, (this.caseSteps.get(caseId) ?? 0) + 1);
      this.consecutiveFailures = 0;
      if (
        ["test_record_result", "test_record_assertion", "test_add_discovery", "test_create_case"].includes(
          tool.name,
        ) ||
        url !== this.o.browser.active.url
      )
        this.loop.progress();
      await this.o.repos.runData.updateStep(stepId, {
        ok: true,
        durationMs,
        urlAfter: this.o.browser.active.url,
      });
      this.update({
        type: "tool",
        stepId,
        seq,
        tool: tool.name,
        target: target.label ?? undefined,
        args: redactedArgs,
        status: "ok",
        durationMs,
        caseId,
      });
      this.o.log.info("tool executed", {
        runId: this.o.runId,
        caseId: caseId ?? undefined,
        stepId,
        tool: tool.name,
        durationMs,
        result: "ok",
        agentState: this.machine.state,
      });
      const redactedOutput = this.o.redactor.value(output);
      if (policy.decision === "require_approval")
        await this.event("mutation_executed", { stepId, tool: tool.name, target: target.label });
      return { callId: call.id, name: call.name, ok: true, output: redactedOutput };
    } catch (error) {
      const durationMs = Date.now() - started;
      const message = this.o.redactor.text((error as Error).message);
      this.consecutiveFailures++;
      await this.o.repos.runData.updateStep(stepId, {
        ok: false,
        error: message,
        durationMs,
        urlAfter: this.o.browser.active.url,
      });
      this.update({
        type: "tool",
        stepId,
        seq,
        tool: tool.name,
        target: target.label ?? undefined,
        args: redactedArgs,
        status: "error",
        error: message,
        durationMs,
        caseId,
      });
      this.o.log.warn("tool failed", {
        runId: this.o.runId,
        stepId,
        tool: tool.name,
        durationMs,
        result: "error",
        error: message,
      });
      if (caseId && tool.category === "browser") this.machine.to("INVESTIGATING_FAILURE");
      const extra = tool.mutating
        ? " This action may change data: do not repeat it automatically; inspect the page first."
        : "";
      return { callId: call.id, name: call.name, ok: false, error: `${message}${extra}` };
    } finally {
      this.mutationWindow = false;
      this.loginWindow = false;
    }
  }

  private async requestApproval(
    stepId: string,
    tool: AnyTool<ToolContext>,
    args: Record<string, unknown>,
    target: Awaited<ReturnType<AgentRuntime["describeTarget"]>>,
    risk: string,
    policy: PolicyDecision,
    reason?: string,
  ): Promise<ApprovalDecision> {
    const request: ApprovalRequest = {
      id: newId("appr"),
      tool: tool.name,
      requestedAction:
        `${tool.name.replace(/^browser_|^file_/, "").replaceAll("_", " ")} ${target.label ? `"${target.label}"` : ""}`.trim(),
      targetDomain: target.host,
      targetRecord: this.o.browser.active.title || null,
      environment: this.o.environment.effectiveKind,
      expectedEffect: this.o.redactor.text(reason ?? `${risk} action`),
      risk,
      reason: policy.reason,
    };
    await this.o.repos.runData.insertApproval({
      id: request.id,
      runId: this.o.runId,
      stepId,
      tool: tool.name,
      actionKey: actionKey(tool.name, args, this.o.browser.active.url),
      requestedAction: request.requestedAction,
      targetDomain: request.targetDomain,
      targetRecord: request.targetRecord,
      environmentKind: request.environment,
      expectedEffect: request.expectedEffect,
      risk,
    });
    const previous = this.machine.state;
    this.machine.to("WAITING_FOR_APPROVAL");
    this.update({ type: "approval", request });
    await this.event("approval_requested", request);
    const decision = await Promise.race([
      this.o.human.approve(request),
      new Promise<ApprovalDecision>((resolve) =>
        this.abort.signal.addEventListener("abort", () => resolve("reject"), { once: true }),
      ),
    ]);
    await this.o.repos.runData.decideApproval(request.id, decision);
    await this.event("approval_decided", { id: request.id, decision });
    await this.o.evidence.json(
      "approval",
      `Approval ${decision}: ${request.requestedAction}`,
      { ...request, decision },
      { caseId: this.ctx.step.caseId, stepId },
      "user",
    );
    this.update({ type: "approval", request: null });
    if (this.abort.signal.aborted) throw new Error("cancelled");
    if (decision === "take_control") {
      await this.askUser(
        "take_control",
        `You took control instead of approving "${request.requestedAction}". Return control when done.`,
      );
    }
    if (this.machine.can(previous))
      this.machine.to(previous === "WAITING_FOR_APPROVAL" ? "EXECUTING" : previous);
    else this.machine.to("EXECUTING");
    return decision;
  }

  private async askUser(kind: string, prompt: string): Promise<{ completed: boolean; note?: string }> {
    const request: UserInputRequest = { id: newId("ui"), kind, prompt: this.o.redactor.text(prompt) };
    const previous = this.machine.state;
    this.machine.to("WAITING_FOR_USER");
    this.update({ type: "user_input", request });
    await this.event("user_input_requested", request);
    this.userInControl = true;
    const answer = await Promise.race([
      this.o.human.userInput(request),
      new Promise<{ completed: boolean; note?: string }>((resolve) => {
        this.pendingUser = resolve;
        this.abort.signal.addEventListener("abort", () => resolve({ completed: false, note: "cancelled" }), {
          once: true,
        });
      }),
    ]);
    this.pendingUser = null;
    this.userInControl = false;
    // Whatever happened while the user was in control, the agent is back in charge now.
    await this.o.browser.setController("ai");
    this.update({ type: "controller", controller: "ai" });
    this.update({ type: "user_input", request: null });
    await this.event("user_input_completed", { id: request.id, completed: answer.completed });
    if (this.abort.signal.aborted) throw new Error("cancelled");
    this.machine.to(
      previous === "WAITING_FOR_USER" || previous === "WAITING_FOR_APPROVAL" ? "EXECUTING" : previous,
    );
    return answer;
  }

  /** Closes unresolved cases honestly, reconciles, writes reports and sets the terminal state. */
  private async closeAndReport(
    unresolvedReason: string,
    terminal: "COMPLETED" | "CANCELLED" | "FAILED",
    failure?: string,
    summary?: string,
  ) {
    if (!this.machine.terminal && this.machine.can("RECONCILING_COVERAGE"))
      this.machine.to("RECONCILING_COVERAGE");
    const closed = this.plan.closeUnresolved(unresolvedReason);
    for (const c of closed) await this.ctx.persistCase(c.id);
    if (closed.length)
      await this.event("cases_closed_not_tested", { count: closed.length, reason: unresolvedReason });
    const cleaned = await this.o.fixtures.cleanup().catch(() => []);
    await this.event("cleanup_completed", {
      note: `removed ${cleaned.length} staged fixture file(s) from the run sandbox; records created in the target are listed under created test data and were not deleted`,
    });
    await this.o.repos.runs.update(this.o.runId, {
      stepCount: this.stepSeq,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      summary: summary ?? null,
      failureReason: failure ?? null,
      endedAt: new Date().toISOString(),
    });
    if (!this.machine.terminal && this.machine.can("GENERATING_REPORT")) this.machine.to("GENERATING_REPORT");
    if (terminal === "COMPLETED") this.machine.to("COMPLETED");
    else this.machine.force(terminal);
    // State is already terminal; the report reflects it.
    await this.o.repos.runs.update(this.o.runId, { state: this.machine.state });
    try {
      const files = await this.o.generateReport(this.o.runId);
      await this.event("report_generated", { files: files.map((f) => f.format) });
    } catch (error) {
      this.o.log.error("report generation failed", { runId: this.o.runId, error: (error as Error).message });
      await this.event("report_failed", { error: (error as Error).message });
    }
  }
}

function safeHost(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function policySummary(
  kind: EnvironmentKind,
  scope: ScopeProfile,
  domains: string[],
  mode: ActionMode = "auto",
): string[] {
  const prod = isProductionLike(kind);
  const modeLine =
    mode === "read_only"
      ? "Action mode: read-only (chosen by the user). Reading, navigating, typing and signing in are allowed; creating, changing, uploading, deleting and integrations are denied; downloads need approval. Unapproved non-GET requests are blocked at the network level."
      : mode === "ask"
        ? "Action mode: ask first (chosen by the user). Reading, navigating, typing and signing in are allowed; every change, upload, download, integration and destructive action needs the user's approval. Unapproved non-GET requests are blocked at the network level."
        : mode === "full"
          ? "Action mode: full access (chosen by the user). Changes run without asking; destructive or irreversible actions still need approval."
          : prod
            ? "Production rules: reading and navigating are allowed; creating, submitting state changes, uploading, downloading and integrations need user approval; deleting, financial changes, refunds, publishing, permission changes and other irreversible actions are denied. Unapproved non-GET requests are blocked at the network level."
            : `Non-production (${kind}): actions are allowed except destructive ones, which need approval.`;
  return [
    `Allowed domains: ${domains.join(", ") || "none"}`,
    modeLine,
    scope === "read_only_audit"
      ? "Scope is read-only audit: actions that change data will be denied."
      : `Scope: ${scope}.`,
  ];
}

/**
 * Default scope when the project has none. In auto mode production-like targets get a read-only audit; once the user
 * picked an action mode, that mode governs changes and the scope is standard.
 */
export function defaultScope(kind: EnvironmentKind, mode: ActionMode = "auto"): ScopeProfile {
  if (mode !== "auto") return "standard";
  return isProductionLike(kind) ? "read_only_audit" : "standard";
}
