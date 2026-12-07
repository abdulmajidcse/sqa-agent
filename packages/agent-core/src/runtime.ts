import type { BrowserSession } from "@sqa/browser-runtime";
import type { EvidenceService } from "@sqa/evidence-service";
import { FOLLOW_UP_PREFIX, MID_RUN_PREFIX, renderContext } from "@sqa/model-gateway";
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
import {
  type ChecklistItem,
  type DiscoveryRecord,
  extractChecklist,
  itemLabel,
  TestPlan,
  totals,
  uncoveredItems,
} from "@sqa/test-domain";
import type { AnyTool, ToolRegistry } from "@sqa/tool-registry";
import { compactHistory } from "./compaction";
import type { DownloadAnalyzer, FixtureResolver, KnowledgeRetriever, ToolContext } from "./context";
import { actionKey, type Budgets, billedInput, DEFAULT_BUDGETS, LoopDetector } from "./guards";
import { StateMachine, stateForTool } from "./state-machine";
import {
  type AgentSetup,
  createTeamRouter,
  HANDOFF,
  HANDOFF_TOOL,
  HandoffInput,
  ownerOf,
  owns,
  roleFromHistory,
  roleLabel,
  type TeamRole,
  teamContext,
} from "./team";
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

/** How a request for the user ended. `secretRef` names a one-time code the user sent in chat. */
export interface UserInputAnswer {
  completed: boolean;
  note?: string;
  secretRef?: string;
  /** Sign-in details the user entered in the app for a "credentials" request. Become run-only secrets; never in history. */
  secrets?: { username?: string; password?: string };
}

/** The desktop app (or a test) implements this to answer the agent's questions. */
export interface HumanInterface {
  approve(request: ApprovalRequest): Promise<ApprovalDecision>;
  /** Resolves when the user returns control or answers. */
  userInput(request: UserInputRequest): Promise<Omit<UserInputAnswer, "secretRef">>;
}

export type RunUpdate =
  | { type: "state"; state: AgentState }
  | { type: "controller"; controller: Controller }
  | {
      type: "message";
      role: "assistant" | "system";
      text: string;
      /** The QA team member that wrote it, in a team run. */
      agent?: string;
    }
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
  /** One agent, or the QA team (planner, executor, reviewer) taking turns on the same run. */
  agents?: AgentSetup;
  environment: ToolContext["environment"];
  provider: ModelProvider;
  providerLabel: string;
  fallbackProvider?: ModelProvider;
  system: string;
  registry: ToolRegistry<ToolContext>;
  toolSettings?: { enabled?: string[]; disabled?: string[] };
  browser: BrowserSession;
  /** Folder for commands and files on the user's computer; without one the system tools are not offered. */
  workspace?: string;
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
  /** Capture screenshots as evidence; off (the default), evidence is a text record of the page. */
  screenshots?: boolean;
  human: HumanInterface;
  budgets?: Partial<Budgets>;
  onUpdate?: (u: RunUpdate) => void;
  /**
   * Called when the user allows another host during the run, so the browser host's navigation filter admits it too
   * (the runtime's own list already includes it).
   */
  onHostAllowed?: (host: string) => void;
  /** The sites the user's brief names, opened once before planning (`preflight`) to find unreachable ones early. */
  preflightUrls?: string[];
  /** Called after tests have been closed, to write reports. Returns report paths. */
  generateReport(runId: string): Promise<{ format: string; path: string }[]>;
  /**
   * A follow-up the user sent in the same chat after the run ended. With `restore`, the run continues from its
   * transcript with this message instead of a restart note.
   */
  followUp?: {
    text: string;
    attachments?: Attachment[];
    /** Tokens the run used before, so its totals keep adding up. */
    usage?: { inputTokens: number; outputTokens: number };
  };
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

/** A one-time code typed in chat: the whole message is the code, or it contains exactly one 4–8 digit number. */
export function codeInMessage(text: string): string | undefined {
  const t = text.trim();
  if (/^[A-Za-z0-9-]{3,12}$/.test(t) && /\d/.test(t)) return t;
  const digits = t.match(/\b\d{4,8}\b/g);
  return digits?.length === 1 ? digits[0] : undefined;
}

const OBSERVATION_RESULT_LIMIT = 3;
/**
 * Older observations are trimmed in batches, not one per turn: every trim edits history, which restarts the prompt
 * cache from that point (and on some models invalidates earlier reasoning), so it should happen rarely.
 */
const OBSERVATION_TRIM_AT = 7;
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
  /** Input tokens of this allowance, weighted by price (`billedInput`); the token limit applies to these. */
  private billedTokens = 0;
  /** Times the run continued past a limit by itself, and the results recorded when the allowance started. */
  private extensions = 0;
  private resultsAtAllowance = 0;
  private turnsAtAllowance = 0;
  private timeAtAllowance = Date.now();
  private outputAtAllowance = 0;
  /** Messages already written to the event log as `transcript` checkpoints. */
  private checkpointed = 0;
  /** The last run state rendered into history, and how many change-only states followed it. */
  private frozenState: { lines: Set<string>; deltas: number } | undefined;
  private outputTokens = 0;
  private readonly abort = new AbortController();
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
  private pendingUser: ((r: UserInputAnswer) => void) | null = null;
  /** The request the agent is waiting on, so a chat message can answer it. */
  private pendingRequest: UserInputRequest | null = null;
  /** Chat messages that arrived while the agent was working; added to history before the next model turn. */
  private readonly inbox: AgentMessage[] = [];
  /** One-time codes the user sent in chat, by secret ref. Never in history, logs or the event log. */
  private readonly chatSecrets = new Map<string, string>();
  /** Steps before this segment of the run: a follow-up gets a fresh step budget. */
  private stepBase = 0;
  private readonly priorTokens: { inputTokens: number; outputTokens: number };
  /** The action mode in force; the user can change it from the composer while the run works. */
  private actionMode: ActionMode;
  private scope: ScopeProfile;
  /** Set when a limit was reached: the agent has a few turns left to record results and finish. */
  private wrapUp: { reason: string; turnsLeft: number } | undefined;
  /**
   * Plan progress (cases, results) when finishing was last pushed back (`finishPushback`). Another push-back needs
   * progress since, so an agent that truly cannot go on still finishes.
   */
  private pushedBackAt: string | undefined;
  /** The push-back given this model turn, repeated to a second finish call in the same turn. */
  private pushback: { turn: number; reason: string } | undefined;
  /** Items the goal's brief lists (a task list in the goal or its files); each should get a case. */
  private checklist: ChecklistItem[] = [];
  /** In a team run: the member whose turn it is, and the LangGraph router that picks the next one. */
  private team: { role: TeamRole; router: ReturnType<typeof createTeamRouter> } | undefined;
  /** Tool names offered this run, for the team's run state. */
  private offeredNames: string[] = [];
  /** Hosts the user refused for this run when asked: browsing there is denied without asking again. */
  private readonly refusedHosts = new Set<string>();

  constructor(private readonly o: RunOptions) {
    this.budgets = { ...DEFAULT_BUDGETS, ...o.budgets };
    this.actionMode = o.actionMode ?? "auto";
    this.scope = o.scope;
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
    this.stepBase = o.followUp ? this.stepSeq : 0;
    this.priorTokens = o.followUp?.usage ?? { inputTokens: 0, outputTokens: 0 };
    this.checkpointed = o.restore ? this.messages.length : 0;
    this.provider = o.provider;
    if (o.agents === "team" && o.environment.baseUrl !== "about:blank")
      this.team = { role: roleFromHistory(this.messages), router: createTeamRouter() };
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

  /**
   * A message the user typed in the chat while the run is active. If the agent is waiting for them it answers that
   * request: for a one-time code the code becomes a run-only secret the model fills by reference, never sees, and
   * control returns to the agent. Otherwise the message (and its files) reaches the model at its next turn.
   */
  async sendUserMessage(
    text: string,
    attachments: Attachment[] = [],
  ): Promise<{ delivered: "answer" | "code" | "queued" }> {
    if (this.machine.terminal) throw new Error("the run has ended");
    const request = this.pendingRequest;
    // Sign-in details are entered in the app's form, not in chat: a chat message then is just a message.
    const resolve = request?.kind === "credentials" ? null : this.pendingUser;
    const code = request?.kind === "otp" ? codeInMessage(text) : undefined;
    if (code) this.o.redactor.addSecret(code);
    await this.event("user_message", {
      text: this.o.redactor.text(text),
      files: attachments.map((a) => a.name),
    });
    const queue = (content: string) =>
      this.inbox.push({
        role: "user",
        content: this.o.redactor.text(content),
        ...(attachments.length ? { attachments: this.redactAttachments(attachments) } : {}),
      });
    if (request && resolve && code) {
      const ref = `chat_code_${this.chatSecrets.size + 1}`;
      this.chatSecrets.set(ref, code);
      if (attachments.length) queue(`${MID_RUN_PREFIX}\n\n(files attached)`);
      resolve({
        completed: true,
        note: `The user sent the one-time code in the chat instead of typing it in the page. It is stored as secretRef "${ref}" (you cannot see it): fill the code field with browser_fill and that secretRef, then submit.`,
        secretRef: ref,
      });
      return { delivered: "code" };
    }
    if (request && resolve && request.kind === "allow_host") {
      // "no", "don't", "deny" refuse the host; anything else allows it.
      const refused = /^\s*(no|nope|don'?t|do not|deny|refuse|block|stop)\b/i.test(text);
      resolve({ completed: !refused, note: `The user answered in the chat: ${this.o.redactor.text(text)}` });
      return { delivered: "answer" };
    }
    if (request && resolve) {
      if (attachments.length) queue(`${MID_RUN_PREFIX}\n\n(files attached to the answer below)`);
      resolve({ completed: true, note: `The user answered in the chat: ${this.o.redactor.text(text)}` });
      return { delivered: "answer" };
    }
    queue(`${MID_RUN_PREFIX}\n\n${text}`);
    return { delivered: "queued" };
  }

  /**
   * The user picked another action mode in the composer. It applies from the next action: the policy, the network
   * guard and the run state the model sees all follow it. A read-only audit scope chosen by "auto" is lifted for an
   * explicit mode, as at run start.
   */
  async setActionMode(mode: ActionMode) {
    if (mode === this.actionMode) return;
    const from = this.actionMode;
    this.actionMode = mode;
    if (mode !== "auto" && this.scope === "read_only_audit") this.scope = "standard";
    await this.o.repos.runs.update(this.o.runId, { actionMode: mode, scope: this.scope });
    await this.installNetworkGuard();
    await this.event("action_mode_changed", { from, to: mode });
  }

  private redactAttachments(attachments: Attachment[]): Attachment[] {
    return attachments.map((a) => (a.kind === "text" ? { ...a, text: this.o.redactor.text(a.text) } : a));
  }

  /** An assistant message for the chat: shown live and kept in the event log, so the chat can be reopened later. */
  private say(text: string) {
    const redacted = this.o.redactor.text(text);
    const agent = this.team ? roleLabel(this.team.role) : undefined;
    this.update({ type: "message", role: "assistant", text: redacted, ...(agent ? { agent } : {}) });
    void this.event("assistant_message", { text: redacted, ...(agent ? { agent } : {}) });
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
    const refs = () => this.secretRefs();
    return {
      runId: this.o.runId,
      projectId: this.o.projectId,
      environment: this.o.environment,
      browser: this.o.browser,
      ...(this.o.workspace ? { workspace: this.o.workspace } : {}),
      signal: this.abort.signal,
      plan: this.plan,
      discoveries: this.discoveries,
      evidence: this.o.evidence,
      repos: this.o.repos,
      redactor: this.o.redactor,
      log: this.o.log,
      secret: async (ref) => this.chatSecrets.get(ref) ?? this.o.secret(ref),
      get secretRefs() {
        return refs();
      },
      fixtures: this.o.fixtures,
      knowledge: this.o.knowledge,
      downloads: this.o.downloads,
      baselines: this.o.baselines,
      screenshots: this.o.screenshots === true,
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
      finishPushback: () => this.finishPushback(),
    };
  }

  /** The brief's items still without a case, for the model. */
  private briefRemaining() {
    const missing = uncoveredItems(
      this.checklist,
      [...this.plan.cases.values()].map((c) => c.title),
    );
    return `The brief lists ${this.checklist.length} items and ${missing.length} have no case yet (${missing
      .slice(0, 60)
      .map((i) => i.id ?? i.title)
      .join(", ")}${missing.length > 60 ? ", …" : ""}): keep testing them in order.`;
  }

  /** Whether the brief lists items without a case, and the run could test them. */
  private briefLeft() {
    if (this.wrapUp || this.budgetExceeded() || !this.checklist.length) return false;
    return (
      uncoveredItems(
        this.checklist,
        [...this.plan.cases.values()].map((c) => c.title),
      ).length > 0
    );
  }

  /**
   * Why the agent should keep testing instead of finishing: brief items without a case, or cases without a result.
   * Undefined when it may finish: all done, a limit was hit, or nothing changed since the last push-back.
   */
  private finishPushback(): string | undefined {
    if (this.wrapUp || this.budgetExceeded()) return undefined;
    const cases = [...this.plan.cases.values()];
    const missing = uncoveredItems(
      this.checklist,
      cases.map((c) => c.title),
    );
    const open = this.plan.unresolved();
    if (!missing.length && !open.length) return undefined;
    if (this.pushback?.turn === this.modelTurns) return this.pushback.reason;
    const progress = `${cases.length}/${cases.filter((c) => c.status).length}`;
    if (this.pushedBackAt === progress) return undefined;
    this.pushedBackAt = progress;
    void this.event("finish_pushed_back", { uncovered: missing.length, open: open.length });
    const parts = ["not finished: the QA is not complete and there is budget left to continue."];
    if (missing.length)
      parts.push(
        `The brief lists ${this.checklist.length} items to test and ${missing.length} have no case yet: ${missing
          .slice(0, 60)
          .map((i) => itemLabel(i))
          .join(
            "; ",
          )}${missing.length > 60 ? ` and ${missing.length - 60} more` : ""}. Create a case for each (title starting with its id, expected result from what the brief says must be true) and test them in the brief's order.`,
      );
    if (open.length)
      parts.push(
        `${open.length} case(s) have no result yet: ${open
          .slice(0, 40)
          .map((c) => `${c.id} "${c.title}"`)
          .join(
            ", ",
          )}. Test each one now like a careful human tester would (a failed or blocked dependency does not stop you checking a case another way).`,
      );
    parts.push(
      "Record BLOCKED, NOT_TESTED or SKIPPED with a concrete reason only for items you truly cannot run (a blocker that stops one flow rarely stops the others). If you finish again without testing more, the run ends with the rest listed as not tested.",
    );
    const reason = parts.join(" ");
    this.pushback = { turn: this.modelTurns, reason };
    return reason;
  }

  /** Request guard for production-like environments: blocks non-GET requests outside approved windows. */
  private installNetworkGuard() {
    const env = this.o.environment;
    if (!guardActive(this.actionMode, env.effectiveKind)) return this.o.browser.setGuard(undefined);
    return this.o.browser.setGuard((req) => {
      const d = decideRequest(req, {
        mode: this.actionMode,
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
      scope: this.scope,
      agentState: this.machine.state,
      policySummary: policySummary(env.effectiveKind, this.scope, env.allowedDomains, this.actionMode),
      secretRefs: this.secretRefs(),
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
      ...(this.o.workspace ? { workspace: this.o.workspace } : {}),
      ...(this.checklist.length
        ? {
            brief: {
              total: this.checklist.length,
              uncovered: uncoveredItems(
                this.checklist,
                [...p.cases.values()].map((c) => c.title),
              ).map((i) => i.id ?? i.title),
            },
          }
        : {}),
      ...(this.team ? { agent: teamContext(this.team.role, this.offeredNames) } : {}),
      stepCount: this.stepSeq,
      remainingSteps: Math.max(0, this.budgets.maxSteps - (this.stepSeq - this.stepBase)),
    };
  }

  private secretRefs() {
    return [...new Set([...this.o.secretRefs, ...this.chatSecrets.keys()])];
  }

  /** Runs to a terminal state. Never throws; failures become the FAILED state with a reason. */
  async run(): Promise<AgentState> {
    this.ctx = this.buildContext();
    this.checklist = this.briefChecklist();
    try {
      // The brief's ids in order, so the report follows the brief (A1, A2, …, B1) rather than the order cases were made.
      const ids = this.checklist.flatMap((i) => (i.id ? [i.id] : []));
      if (ids.length && !this.o.restore) await this.event("brief_checklist", { ids });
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
      if (this.o.restore && this.o.followUp) {
        this.machine.to("UNDERSTANDING_GOAL");
        this.machine.to("CLASSIFYING_ENVIRONMENT");
        this.machine.to("LOADING_PROJECT_KNOWLEDGE");
        this.machine.to("DISCOVERING");
        const { text, attachments } = this.o.followUp;
        // Cases the run stopped before reaching are open again, so "continue" or "finish the QA" can test them.
        const reopened = this.plan.reopenNeverRan();
        for (const c of reopened) await this.ctx.persistCase(c.id);
        if (reopened.length) await this.event("cases_reopened", { count: reopened.length });
        await this.event("run_continued", {
          text: this.o.redactor.text(text),
          files: (attachments ?? []).map((a) => a.name),
          steps: this.stepSeq,
        });
        const general = this.o.environment.baseUrl === "about:blank" && this.plan.cases.size === 0;
        this.messages.push({
          role: "user",
          content: this.o.redactor.text(
            general
              ? `${FOLLOW_UP_PREFIX}\n\n${text}\n\n(Earlier messages and files in this chat are above.)`
              : `${FOLLOW_UP_PREFIX}\n\n${text}\n\n(The run continues with the same plan and history; add cases for new work.${
                  reopened.length
                    ? ` ${reopened.length} planned case(s) the run did not reach before are open again: test them if the message asks to continue or complete the QA.`
                    : ""
                } The browser was reopened, so earlier element ids are invalid: inspect first. Files attached earlier in this chat are in the earlier messages.${
                  this.o.restore.unresolvedMutation
                    ? ` The last action (${this.o.restore.unresolvedMutation.tool}) may or may not have taken effect; do not repeat it without checking.`
                    : ""
                })`,
          ),
          ...(attachments?.length ? { attachments: this.redactAttachments(attachments) } : {}),
        });
      } else if (this.o.restore) {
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
          files: (this.o.attachments ?? []).map((a) => this.o.redactor.text(a.name)),
          scope: this.scope,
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
        await this.preflight();
      }
      await this.loopUntilDone();
    } catch (error) {
      if (this.abort.signal.aborted) {
        await this.finishCancelled();
      } else {
        const message = (error as Error).message;
        this.o.log.error("run failed", { runId: this.o.runId, error: message });
        await this.event("run_failed", { error: message });
        await this.closeAndReport(
          `run failed: ${message}`,
          "FAILED",
          message,
          `The run stopped: ${message}.`,
        );
      }
    }
    return this.machine.state;
  }

  /** The task list in the goal, its files and a follow-up's files; none for a general chat. */
  private briefChecklist(): ChecklistItem[] {
    if (this.o.environment.baseUrl === "about:blank") return [];
    const texts: string[] = [];
    const add = (content: string, attachments?: Attachment[]) => {
      texts.push(content);
      for (const a of attachments ?? []) if (a.kind === "text") texts.push(a.text);
    };
    const first = this.messages[0];
    if (first?.role === "user") add(first.content, first.attachments);
    if (this.o.followUp) add(this.o.followUp.text, this.o.followUp.attachments);
    return extractChecklist(texts);
  }

  /**
   * Brief items that never got a case become cases now, so the report lists them (as not tested) beside the rest and
   * a follow-up "continue" reopens them.
   */
  private async planUncovered() {
    const missing = uncoveredItems(
      this.checklist,
      [...this.plan.cases.values()].map((c) => c.title),
    );
    if (!missing.length) return;
    const existing = this.plan.suites.size;
    const suite = [...this.plan.suites.values()][0] ?? this.plan.createSuite("Listed in the brief");
    if (this.plan.suites.size > existing)
      await this.o.repos.runData.insertSuite({ ...suite, runId: this.o.runId });
    for (const i of missing) {
      const must = /Must be true:\s*(.+)$/i.exec(i.detail)?.[1] ?? i.detail;
      const c = this.plan.createCase({
        suiteId: suite.id,
        title: this.o.redactor.text(itemLabel(i)).slice(0, 200),
        objective: this.o.redactor.text(i.detail || i.title).slice(0, 2000),
        expected: this.o.redactor.text(must || "As the brief describes.").slice(0, 2000),
      });
      await this.o.repos.runData.insertCase({ ...c, runId: this.o.runId });
    }
    await this.event("brief_items_planned", { count: missing.length });
  }

  private async finishCancelled() {
    await this.event("run_cancelled", {});
    await this.closeAndReport("run was cancelled before this case ran", "CANCELLED");
  }

  private async loopUntilDone() {
    const offered = this.o.registry
      .available(this.o.environment.effectiveKind, this.o.toolSettings)
      .filter((t) => t.category !== "system" || !!this.o.workspace)
      // Visual comparison needs screenshots.
      .filter((t) => t.name !== "check_visual" || this.o.screenshots === true);
    const offeredNames = new Set(offered.map((t) => t.name));
    this.offeredNames = [...offeredNames];
    // A team run offers every member the same list (a stable, cacheable prefix) plus the handoff tool.
    const toolDefs = [...this.o.registry.definitionsForModel(offered), ...(this.team ? [HANDOFF_TOOL] : [])];

    while (!this.machine.terminal) {
      if (this.abort.signal.aborted) throw new Error("cancelled");
      // Chat messages that arrived while the last turn ran.
      if (this.inbox.length) this.messages.push(...this.inbox.splice(0));
      let budget = this.wrapUp ? undefined : this.budgetExceeded();
      if (budget && (await this.extendAllowance(budget))) budget = undefined;
      if (budget) {
        // A limit does not cut the run off mid-case: the agent records what it has and finishes with a summary.
        await this.event("budget_exceeded", { reason: budget });
        this.update({ type: "message", role: "system", text: `Wrapping up: ${budget}.` });
        this.wrapUp = { reason: budget, turnsLeft: this.budgets.wrapUpTurns };
        // Only the reviewer records results and finishes.
        if (this.team) await this.switchRole("reviewer", `wrapping up: ${budget}`);
        this.messages.push({
          role: "user",
          content: `Limit reached: ${budget}. Do not start new cases. Record the results you have for cases in progress, then call test_finish and control_complete with a summary that says which cases were covered and which were not reached.`,
        });
      }
      if (this.wrapUp && this.wrapUp.turnsLeft-- <= 0)
        return this.closeAndReport(
          `not run: ${this.wrapUp.reason}`,
          "COMPLETED",
          undefined,
          `Stopped: ${this.wrapUp.reason}.`,
        );
      await this.compact();

      const response = await this.callModel(toolDefs);
      this.modelTurns++;
      if (response.usage) {
        this.inputTokens += response.usage.inputTokens;
        this.outputTokens += response.usage.outputTokens;
        this.billedTokens += billedInput(response.usage);
      }
      this.update({
        type: "usage",
        inputTokens: this.priorTokens.inputTokens + this.inputTokens,
        outputTokens: this.priorTokens.outputTokens + this.outputTokens,
        steps: this.stepSeq,
      });
      await this.event("model_response", {
        type: response.type,
        providerRequestId: response.providerRequestId,
        usage: response.usage,
      });

      const agent = this.team ? { agent: this.team.role } : {};
      let handoff: HandoffInput | undefined;
      switch (response.type) {
        case "assistant_message":
          this.messages.push({ role: "assistant", text: response.text, replay: response.replay, ...agent });
          // A plain answer with no testing under way ends the turn, as in a chat; the user replies with a follow-up.
          // Not while the brief still lists untested items: that answer is a progress note, and testing goes on.
          if (![...this.plan.cases.values()].some((c) => !c.status) && !this.briefLeft())
            return this.closeAndReport(
              "not run before the agent answered",
              "COMPLETED",
              undefined,
              response.text,
            );
          this.say(response.text);
          this.messages.push({
            role: "user",
            content: `Continue by calling a tool. Call test_finish and control_complete when done.${
              this.briefLeft() ? ` ${this.briefRemaining()}` : ""
            }`,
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
          this.messages.push({
            role: "assistant",
            text: response.summary,
            replay: response.replay,
            ...agent,
          });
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
            return this.closeAndReport(
              `not run: ${response.message}`,
              "FAILED",
              response.message,
              `The run stopped: ${response.message}.`,
            );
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
          if (response.text) this.say(response.text);
          this.messages.push({
            role: "assistant",
            text: response.text,
            toolCalls: response.calls,
            replay: response.replay,
            ...agent,
          });
          const results: ToolResult[] = [];
          for (const call of response.calls) {
            if (this.abort.signal.aborted) {
              results.push({ callId: call.id, name: call.name, ok: false, error: "run cancelled" });
              continue;
            }
            if (this.team) {
              const r = await this.teamCall(call);
              if (r) {
                results.push(r.result);
                if (r.handoff) {
                  handoff = r.handoff;
                  break;
                }
                continue;
              }
            }
            results.push(await this.executeCall(call, offeredNames));
            if (this.ctx.completeRequested) break;
          }
          // Every call must get a result, even ones skipped after control_complete or a handoff.
          for (const call of response.calls)
            if (!results.find((r) => r.callId === call.id))
              results.push({
                callId: call.id,
                name: call.name,
                ok: false,
                error: handoff
                  ? "not executed: you handed off the turn; the next member decides"
                  : "not executed: run completing",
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
      if (this.team && !this.wrapUp) {
        const open = this.plan.unresolved().length;
        const next = await this.team.router.next(this.team.role, {
          ...(handoff ? { handoff } : {}),
          plan: { cases: this.plan.cases.size, open },
        });
        await this.switchRole(next, handoff?.note);
      }
    }
  }

  /**
   * A team member's call that the team handles itself: a handoff, or a tool the member does not own (rejected with
   * the owner's name). Undefined for an owned registry tool, which takes the normal path.
   */
  private async teamCall(
    call: ToolCall,
  ): Promise<{ result: ToolResult; handoff?: HandoffInput } | undefined> {
    const role = this.team!.role;
    if (call.name === HANDOFF) {
      const parsed = HandoffInput.safeParse(call.arguments ?? {});
      if (!parsed.success) {
        this.consecutiveFailures++;
        return {
          result: {
            callId: call.id,
            name: call.name,
            ok: false,
            error: `invalid arguments for ${HANDOFF}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          },
        };
      }
      const handoff = { ...parsed.data, note: this.o.redactor.text(parsed.data.note) };
      this.consecutiveFailures = 0;
      return {
        result: { callId: call.id, name: call.name, ok: true, output: { handedTo: handoff.to } },
        handoff,
      };
    }
    if (owns(role, call.name) || !this.offeredNames.includes(call.name)) return undefined;
    const owner = ownerOf(call.name);
    this.consecutiveFailures++;
    await this.event("tool_rejected", {
      callId: call.id,
      name: call.name,
      error: `not the ${role}'s tool`,
      agent: role,
    });
    return {
      result: {
        callId: call.id,
        name: call.name,
        ok: false,
        error: `${call.name} is not one of the ${roleLabel(role).toLowerCase()}'s tools${
          owner ? `; it belongs to the ${owner}. Call ${HANDOFF} to hand the turn to the ${owner}` : ""
        }.`,
      },
    };
  }

  /** Gives the turn to another team member, and tells the chat. */
  private async switchRole(next: TeamRole, note?: string) {
    const from = this.team!.role;
    if (next === from) return;
    this.team!.role = next;
    await this.event("agent_turn", { from, to: next, ...(note ? { note } : {}) });
    this.update({
      type: "message",
      role: "system",
      text: `${roleLabel(from)} → ${roleLabel(next)}${note ? `: ${note}` : ""}`,
    });
  }

  /**
   * Compacts a long history into the goal, a note with the plan and what happened, and the newest turns. Rare by
   * design (it restarts the prompt cache); it keeps long QA runs within the model's context and the input budget.
   */
  private async compact(force = false) {
    const max = this.budgets.compactAtChars;
    const next = compactHistory(this.messages, {
      maxChars: force ? 0 : max,
      keepChars: Math.floor(max / 4),
      runState: renderContext(this.agentContext()),
    });
    if (!next) return;
    const before = this.messages.length;
    this.messages = next;
    this.frozenState = undefined;
    await this.o.repos.events.append(this.o.runId, "transcript", {
      reset: true,
      messages: redactTranscript(this.o.redactor, this.messages),
    });
    this.checkpointed = this.messages.length;
    await this.event("history_compacted", { before, after: this.messages.length });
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

  /** Checkpoints new messages so a crashed or followed-up run continues with the same history. Not sent to the UI. */
  private async checkpoint() {
    if (this.messages.length <= this.checkpointed) return;
    await this.o.repos.events.append(this.o.runId, "transcript", {
      messages: redactTranscript(this.o.redactor, this.messages.slice(this.checkpointed)),
    });
    this.checkpointed = this.messages.length;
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

  /** Results recorded so far. */
  private resultCount() {
    return [...this.plan.cases.values()].filter((c) => c.status).length;
  }

  /**
   * A full QA pass finishes in one go: when a step, turn, token or time limit is reached and the allowance produced at
   * least one new result, the run continues with a fresh allowance and compacted history instead of wrapping up. A run
   * that stopped producing results or failed repeatedly wraps up as before, and so does one that used `maxExtensions`.
   */
  private async extendAllowance(reason: string): Promise<boolean> {
    const extendable = /^(step limit|model turn limit|input token|output token|run time)/.test(reason);
    const results = this.resultCount();
    if (!extendable || results <= this.resultsAtAllowance || this.extensions >= this.budgets.maxExtensions)
      return false;
    this.extensions++;
    this.resultsAtAllowance = results;
    this.stepBase = this.stepSeq;
    this.turnsAtAllowance = this.modelTurns;
    this.outputAtAllowance = this.outputTokens;
    this.billedTokens = 0;
    this.timeAtAllowance = Date.now();
    await this.event("budget_extended", { reason, extension: this.extensions, results });
    this.update({
      type: "message",
      role: "system",
      text: `${reason[0]!.toUpperCase()}${reason.slice(1)}; testing is making progress, so it continues (${this.extensions}/${this.budgets.maxExtensions}).`,
    });
    // A fresh allowance starts from a small history: only the goal, a summary and the newest turns are resent.
    await this.compact(true);
    return true;
  }

  private budgetExceeded(): string | undefined {
    const b = this.budgets;
    if (this.stepSeq - this.stepBase >= b.maxSteps) return `step limit of ${b.maxSteps} reached`;
    if (this.modelTurns - this.turnsAtAllowance >= b.maxModelTurns)
      return `model turn limit of ${b.maxModelTurns} reached`;
    if (this.billedTokens >= b.maxInputTokens) return "input token budget exhausted";
    if (this.outputTokens - this.outputAtAllowance >= b.maxOutputTokens)
      return "output token budget exhausted";
    if (Date.now() - this.timeAtAllowance > b.maxRunMs) return "run time limit reached";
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
    await this.checkpoint();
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

  /** Tools that wait for a person (approval, user input, pause) are not timed. */
  private withToolTimeout<T>(tool: AnyTool<ToolContext>, work: Promise<T>): Promise<T> {
    // Commands carry their own timeout (up to 10 minutes).
    if (tool.category === "control" || tool.name === "system_run_command") return work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ms = this.budgets.toolTimeoutMs;
    return Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${tool.name} timed out after ${Math.round(ms / 1000)}s`)),
          ms,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  }

  private async describeTarget(tool: AnyTool<ToolContext>, args: Record<string, unknown>) {
    // Web reading and the user's computer are not the target application: no host or element to check.
    if (tool.category === "web" || tool.category === "system") {
      // What the feed shows next to the verb: the command, path, query or address.
      const what = args.command ?? args.query ?? args.url ?? args.pattern ?? args.path;
      return {
        host: "",
        label: typeof what === "string" ? this.o.redactor.text(what).slice(0, 200) : undefined,
        describe: null,
        ownedTestRecord: false,
      };
    }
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
                mode: this.actionMode,
              },
            );
    if (
      (tool.name === "browser_open" || tool.name === "browser_new_tab") &&
      typeof args.url === "string" &&
      !hostAllowed(safeHost(args.url), this.o.environment.allowedDomains) &&
      !(await this.askToAllowHost(safeHost(args.url)))
    )
      policy = {
        decision: "deny",
        reason: `${safeHost(args.url)} is not in this run's allowed domains and the user did not allow it`,
        rule: "domain.not_allowed",
      };
    if (
      this.scope === "read_only_audit" &&
      ["mutate", "upload", "destructive", "external", "execute"].includes(risk) &&
      !isAuth
    )
      policy = {
        decision: "deny",
        reason: "read-only audit scope: actions that change data are not executed",
        rule: "scope.read_only",
      };
    const priorDenial = this.deniedKeys.get(`${tool.name}|${target.label ?? ""}|${target.host}`);
    if (priorDenial) policy = { decision: "deny", reason: priorDenial, rule: "previously_denied" };
    // Autonomous: the user chose not to be asked. Denials (domains, disabled tools) still hold.
    if (this.actionMode === "autonomous" && policy.decision === "require_approval")
      policy = {
        decision: "allow",
        reason: `${policy.reason}; allowed without asking in autonomous mode`,
        rule: "mode.autonomous",
      };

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
        error:
          policy.rule === "domain.not_allowed"
            ? `denied by policy (${policy.rule}): ${policy.reason}. Do not retry; record the cases that need this host as BLOCKED, naming the host as the blocker.`
            : `denied by policy (${policy.rule}): ${policy.reason}. Do not retry; record affected cases as SKIPPED with skipBasis "policy".`,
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
        !guardActive(this.actionMode, this.o.environment.effectiveKind));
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
      const output = await this.withToolTimeout(tool, this.o.registry.execute(tool, args, this.ctx));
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
        tool.name === "system_run_command"
          ? `run: ${this.o.redactor.text(String(args.command)).slice(0, 500)}`
          : tool.category === "system"
            ? `${tool.name.replace(/^system_/, "").replaceAll("_", " ")} ${String(args.path ?? "")}`.trim()
            : `${tool.name.replace(/^browser_|^file_/, "").replaceAll("_", " ")} ${target.label ? `"${target.label}"` : ""}`.trim(),
      targetDomain: tool.category === "system" ? "this computer" : target.host,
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

  /**
   * A page the agent wants is on a host outside the run's list. The user decides once per host: allowed, it joins the
   * list for this run (runtime and browser host); refused, the agent records the cases that need it as BLOCKED. This
   * asks in every mode, Auto included: the domain list is the user's, and only the user widens it.
   */
  private async askToAllowHost(host: string): Promise<boolean> {
    if (!host || this.refusedHosts.has(host) || this.o.environment.allowedDomains.includes("*")) return false;
    const answer = await this.askUser(
      "allow_host",
      `The agent wants to open ${host}, which is not one of the sites this run may visit (${this.o.environment.allowedDomains.join(", ")}). Allow ${host} for this run?`,
    );
    if (!answer.completed) {
      this.refusedHosts.add(host);
      await this.event("host_refused", { host });
      return false;
    }
    this.allowHost(host);
    return true;
  }

  private allowHost(host: string) {
    const list = this.o.environment.allowedDomains;
    if (!list.includes(host)) list.push(host);
    this.o.onHostAllowed?.(host);
    void this.event("host_allowed", { host });
  }

  /**
   * Before planning, each site the brief names is opened once. One that does not load is raised with the user right
   * away, instead of a run that skips everything on it; the outcome reaches the model as a note.
   */
  private async preflight() {
    if (this.o.environment.baseUrl === "about:blank" || !this.o.preflightUrls?.length) return;
    const tab = this.o.browser.active;
    const results: { url: string; ok: boolean; error?: string }[] = [];
    for (const url of this.o.preflightUrls) {
      try {
        await tab.navigate(url);
        results.push({ url, ok: true });
      } catch (error) {
        results.push({ url, ok: false, error: (error as Error).message });
      }
    }
    await this.event("preflight", { results });
    const down = results.filter((r) => !r.ok);
    let note = `Before you started, the app opened each site the brief names: ${results.map((r) => `${safeHost(r.url)} ${r.ok ? "loaded" : `did not load (${r.error})`}`).join("; ")}.`;
    if (down.length) {
      const answer = await this.askUser(
        "question",
        `${down.map((d) => safeHost(d.url)).join(", ")} did not load (${down[0]!.error}). Start the site and press Return control to check again, or press Could not complete to test the rest.`,
      );
      if (answer.completed) {
        const again: string[] = [];
        for (const d of down)
          again.push(
            await tab
              .navigate(d.url)
              .then(() => `${safeHost(d.url)} now loads`)
              .catch((e: Error) => `${safeHost(d.url)} still does not load (${e.message})`),
          );
        note += ` After the user's check: ${again.join("; ")}.`;
      }
      note += " Record cases on a site that does not load as BLOCKED with the reason, not SKIPPED.";
    }
    this.messages.push({ role: "user", content: note });
  }

  private async askUser(kind: string, prompt: string): Promise<UserInputAnswer> {
    const request: UserInputRequest = { id: newId("ui"), kind, prompt: this.o.redactor.text(prompt) };
    const previous = this.machine.state;
    this.machine.to("WAITING_FOR_USER");
    this.update({ type: "user_input", request });
    await this.event("user_input_requested", request);
    this.userInControl = true;
    const raw = await Promise.race([
      this.o.human.userInput(request),
      new Promise<UserInputAnswer>((resolve) => {
        this.pendingUser = resolve;
        this.pendingRequest = request;
        this.abort.signal.addEventListener("abort", () => resolve({ completed: false, note: "cancelled" }), {
          once: true,
        });
      }),
    ]);
    this.pendingUser = null;
    this.pendingRequest = null;
    this.userInControl = false;
    const { secrets, ...answer } = raw;
    const refs: string[] = [];
    for (const [ref, value] of Object.entries(secrets ?? {}))
      if (value) {
        this.o.redactor.addSecret(value);
        this.chatSecrets.set(ref, value);
        refs.push(ref);
      }
    if (refs.length)
      answer.note = `The user entered sign-in details in the app. Fill them with browser_fill and secretRef ${refs.map((r) => `"${r}"`).join(" and ")} (you cannot see them).`;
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

  /** What the run covered, and which cases it did not reach and how to pick them up again. */
  private coverageNote(closed: { title: string }[]): string {
    const t = totals(this.plan.cases.values());
    if (!t.total) return "";
    const counts = (["PASS", "FAIL", "BLOCKED", "INCONCLUSIVE", "SKIPPED", "NOT_TESTED"] as const)
      .filter((k) => t[k])
      .map((k) => `${t[k]} ${k === "NOT_TESTED" ? "not tested" : k.toLowerCase()}`)
      .join(", ");
    const line = `Coverage: ${t.total} case${t.total === 1 ? "" : "s"} — ${counts}.`;
    if (!closed.length) return line;
    const names = closed.slice(0, 8).map((c) => `“${c.title}”`);
    return `${line} Not reached: ${names.join(", ")}${closed.length > 8 ? ` and ${closed.length - 8} more` : ""}. Send “continue” to test them in this chat.`;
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
    // The final turn too, so a follow-up in the same chat sees how the run ended.
    await this.checkpoint().catch(() => undefined);
    await this.planUncovered();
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
      inputTokens: this.priorTokens.inputTokens + this.inputTokens,
      outputTokens: this.priorTokens.outputTokens + this.outputTokens,
      summary: summary ? [summary, this.coverageNote(closed)].filter(Boolean).join("\n\n") : null,
      failureReason: failure ?? null,
      endedAt: new Date().toISOString(),
    });
    if (!this.machine.terminal && this.machine.can("GENERATING_REPORT")) this.machine.to("GENERATING_REPORT");
    if (terminal === "COMPLETED") this.machine.to("COMPLETED");
    else this.machine.force(terminal);
    // State is already terminal; the report reflects it.
    await this.o.repos.runs.update(this.o.runId, { state: this.machine.state });
    const coverage = this.coverageNote(closed);
    if (summary) this.say(coverage ? `${summary}\n\n${coverage}` : summary);
    // A general chat (a question answered, no test cases) is a conversation, not a test run: no report.
    if (this.o.environment.baseUrl === "about:blank" && this.plan.cases.size === 0) return;
    try {
      const files = await this.o.generateReport(this.o.runId);
      await this.event("report_generated", { files: files.map((f) => f.format) });
      // The brief asked for the report at a path: say whether it is there.
      const copy = (await this.o.repos.events.byType(this.o.runId, "report_copy")).at(-1)?.payload as
        | { path: string; written: boolean; error?: string }
        | undefined;
      if (copy)
        this.say(
          copy.written
            ? `Saved the report (Markdown) to ${copy.path}, as the brief asked.`
            : `The brief asked for the report at ${copy.path}, but it was not saved there: ${copy.error ?? "not allowed"}. Export it from the report card instead.`,
        );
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
        : mode === "autonomous"
          ? "Action mode: autonomous (chosen by the user). Every action within the allowed domains runs without approval, including deleting and other irreversible actions; act carefully and only as far as the goal needs."
          : mode === "full"
            ? "Action mode: full access (chosen by the user). Changes run without asking; destructive or irreversible actions still need approval."
            : prod
              ? "Production rules: reading and navigating are allowed; creating, submitting state changes, uploading, downloading and integrations need user approval; deleting, financial changes, refunds, publishing, permission changes and other irreversible actions are denied. Unapproved non-GET requests are blocked at the network level."
              : `Non-production (${kind}): actions are allowed except destructive ones, which need approval.`;
  const commands =
    mode === "read_only"
      ? "Commands and file changes on the user's computer are denied; reading files is allowed."
      : mode === "autonomous"
        ? "Commands and file changes on the user's computer run without asking."
        : mode === "ask"
          ? "Every command and file change on the user's computer needs approval."
          : "Commands on the user's computer need approval; file changes in the workspace do not.";
  return [
    `Allowed domains: ${domains.includes("*") ? "any site (general chat)" : domains.join(", ") || "none"}`,
    modeLine,
    commands,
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
