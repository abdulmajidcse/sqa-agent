import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChromiumTestHost, findChromium } from "@sqa/browser-runtime";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { analyzeFile } from "@sqa/file-analysis";
import { FixtureManager } from "@sqa/fixture-manager";
import { KnowledgeService } from "@sqa/knowledge-service";
import { createProvider, MockProvider, SYSTEM_PROMPT } from "@sqa/model-gateway";
import { briefTarget } from "@sqa/policy-engine";
import { buildReportModel, renderDocx, renderMarkdown } from "@sqa/report-engine";
import { Redactor, silentLogger } from "@sqa/shared";
import { createRepositories, MemoryCredentialStore, openStorage, type Storage } from "@sqa/storage";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ApprovalRequest, createRun, type HumanInterface, type RunUpdate, reportInput } from "../src";

const require = createRequire(import.meta.url);

let dir: string;
let storage: Storage;
let demo: RunningDemo;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sqa-journey-"));
  storage = openStorage(join(dir, "app.db"));
});
afterEach(async () => {
  storage.close();
  await demo?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(
  kind: "local" | "production",
  otp = true,
  path = "/",
  actionMode?: string,
  storedAccount = true,
) {
  demo = await startDemoTarget({ otp });
  const repos = createRepositories(storage.db);
  const credentials = new MemoryCredentialStore();
  await credentials.set("demo.username", "qa.user@example.test");
  await credentials.set("demo.password", "Correct-Horse-9");
  const project = await repos.projects.create({ name: "Demo" });
  const env = await repos.projects.addEnvironment({
    projectId: project.id,
    name: kind === "local" ? "Local demo" : "Prod (simulated)",
    baseUrl: `${demo.url}${path}`,
    kind,
    allowedDomains: ["127.0.0.1"],
    credentialRefs: storedAccount ? { username: "demo.username", password: "demo.password" } : {},
    qaRecordPrefixes: ["QA-AUTO"],
    actionMode: actionMode ?? null,
  });
  await FixtureManager.ensureBuiltins(repos.fixtures, join(dir, "fixtures"));
  return { repos, credentials, project, env };
}

/** Simulated human: approves by policy, and for OTP takes control of the same browser session and types the code. */
function human(
  getSession: () => import("@sqa/browser-runtime").BrowserSession,
  approvals: ApprovalRequest[],
  decide: (r: ApprovalRequest) => "allow_once" | "reject" = () => "allow_once",
): HumanInterface {
  return {
    async approve(r) {
      approvals.push(r);
      return decide(r);
    },
    async userInput(r) {
      // Sign-in details typed into the app's form.
      if (r.kind === "credentials")
        return {
          completed: true,
          secrets: { username: "qa.user@example.test", password: "Correct-Horse-9" },
        };
      if (r.kind !== "otp") return { completed: true };
      const session = getSession();
      await session.setController("user");
      const tab = session.active;
      const obs = await tab.observe();
      const field = obs.elements.find((e) => /code/i.test(e.name) && e.role === "textbox")!;
      const btn = obs.elements.find((e) => e.role === "button" && /verify/i.test(e.name))!;
      await tab.fill(field.id, demo.state.lastOtp.get("qa.user@example.test")!);
      await tab.click(btn.id);
      return { completed: true };
    },
  };
}

interface Live {
  provider: import("@sqa/shared").ModelProvider;
  label: string;
  budgets: Partial<import("../src/guards").Budgets>;
}

/** Screenshots for `runJourney` runs; off, like the app's default. Tests that check images turn it on. */
let journeyScreenshots = false;

async function runJourney(
  goal: string,
  kind: "local" | "production",
  decide?: (r: ApprovalRequest) => "allow_once" | "reject",
  live?: Live,
  path = "/",
  reuse?: Awaited<ReturnType<typeof setup>>,
  provider?: import("@sqa/shared").ModelProvider,
  agents?: "single" | "team",
) {
  const { repos, credentials, project, env } = reuse ?? (await setup(kind, true, path));
  const approvals: ApprovalRequest[] = [];
  const updates: RunUpdate[] = [];
  let sessionRef: import("@sqa/browser-runtime").BrowserSession | undefined;
  const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
  const r = await createRun({
    repos,
    credentials,
    dataDir: dir,
    projectId: project.id,
    environmentId: env.id,
    providerConfigId: live ? "live" : "mock",
    providerLabel: live?.label ?? "Deterministic mock (mock-sqa-1)",
    provider: live?.provider ?? provider ?? new MockProvider(),
    ...(agents ? { agents } : {}),
    screenshots: journeyScreenshots,
    budgets: live?.budgets,
    system: SYSTEM_PROMPT,
    goal,
    host: await ChromiumTestHost.launch(),
    human: human(() => sessionRef!, approvals, decide),
    fixtures: (c) =>
      new FixtureManager(repos.fixtures, {
        projectId: project.id,
        libraryDir: join(dir, "fixtures"),
        sandboxDir: c.sandboxDir,
        environmentKind: c.environmentKind,
        destinationHost: c.destinationHost,
      }),
    knowledge: (k) => knowledge.retriever(project.id, k),
    downloads: { analyze: (p, f, m) => analyzeFile(p, f, m) },
    log: silentLogger,
    appVersion: "test",
    onUpdate: (_id, u) => updates.push(u),
  });
  sessionRef = r.session;
  const state = await r.runtime.run();
  await r.dispose();
  const detail = (await repos.runs.detail(r.run.id))!;
  return { state, detail, approvals, updates, repos, runId: r.run.id };
}

describe("journey 1: login flow on the local demo", () => {
  beforeAll(() => {
    journeyScreenshots = true;
  });
  afterAll(() => {
    journeyScreenshots = false;
  });
  it("discovers, tests, pauses for OTP, records honest statuses and writes reconciled reports", async () => {
    const { state, detail, updates, repos, runId } = await runJourney(
      "Test the complete login flow and give me a report.",
      "local",
    );
    expect(state).toBe("COMPLETED");
    const byTitle = Object.fromEntries(detail.cases.map((c) => [c.title, c.status]));
    expect(byTitle).toEqual({
      "Sign-in with empty fields is rejected": "PASS",
      "Sign-in with a wrong password is rejected": "PASS",
      "Sign-in with valid credentials succeeds": "PASS",
      "Sign out returns to the sign-in page": "PASS",
    });
    // The OTP pause happened, and the user (not the model) entered the code.
    expect(updates.some((u) => u.type === "user_input" && u.request?.kind === "otp")).toBe(true);
    expect(detail.evidence.some((e) => e.type === "user_intervention")).toBe(true);
    // No secret anywhere in persisted data.
    const events = JSON.stringify(await repos.events.list(runId));
    const all = JSON.stringify(detail) + events;
    expect(all).not.toContain("Correct-Horse-9");
    expect(all).not.toMatch(/"\d{6}"/);
    // History carries a full run state now and then, and only the changed lines in between.
    const frozen = (await repos.events.list(runId))
      .filter((e) => e.type === "transcript")
      .flatMap((e) => (e.payload as { messages: { context?: string }[] }).messages)
      .map((m) => m.context)
      .filter((c): c is string => !!c);
    expect(frozen[0]).toMatch(/^Goal: /);
    expect(frozen.some((c) => c.startsWith("Changes since the previous run state"))).toBe(true);
    expect(frozen.filter((c) => c.startsWith("Goal: ")).length).toBeLessThan(frozen.length / 2);
    // Reports.
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.totals).toMatchObject({ PASS: 4, FAIL: 0, total: 4, unresolved: 0 });
    expect(json.reconciliation.ok).toBe(true);
    expect(json.run.complete).toBe(true);
    expect(existsSync(join(dir, "reports", runId, "report.html"))).toBe(true);
    expect(readFileSync(join(dir, "reports", runId, "junit.xml"), "utf8")).toContain('tests="4"');
    expect(readFileSync(join(dir, "reports", runId, "report.html"), "utf8")).not.toContain("Correct-Horse-9");
    // The same report rebuilt from storage, as Markdown and Word: every case appears, nothing secret.
    const model = buildReportModel(await reportInput(repos, runId, { appVersion: "test" }));
    expect(model.totals).toMatchObject({ PASS: 4, total: 4 });
    const md = renderMarkdown(model);
    // A title for what was tested, not the request; each test with what was expected and what happened.
    expect(md).toMatch(/^# /);
    expect(md).not.toMatch(/^# Test the complete login flow/);
    for (const title of Object.keys(byTitle)) expect(md).toContain(title);
    expect(md).toContain("**Expected:**");
    expect(md).toContain("**What happened:**");
    expect(md).toContain("All 4 tests have a result.");
    for (const internal of ["case_", "ev_", runId, "mock", "tokens", dir, "Correct-Horse-9"])
      expect(md).not.toContain(internal);
    const docx = await renderDocx(model);
    expect(docx.subarray(0, 2).toString()).toBe("PK");
    const xml = strFromU8(unzipSync(new Uint8Array(docx))["word/document.xml"]!);
    expect(xml).toContain("Sign-in with valid credentials succeeds");
    expect(xml).toContain("Test results");
    expect(xml).not.toContain("Correct-Horse-9");
    // Screenshot evidence exists on disk with hashes.
    const shots = detail.evidence.filter((e) => e.type === "screenshot");
    expect(shots.length).toBeGreaterThanOrEqual(4);
    expect(existsSync(join(dir, "evidence", runId, shots[0]!.storagePath!))).toBe(true);
  }, 120_000);
});

describe("screenshots off (the default)", () => {
  it("records evidence as a text record of the page, takes no screenshots, and PASS still needs that evidence", async () => {
    const { state, detail } = await runJourney("Test the complete login flow and give me a report.", "local");
    expect(state).toBe("COMPLETED");
    expect(detail.evidence.filter((e) => e.type === "screenshot")).toHaveLength(0);
    const pages = detail.evidence.filter((e) => e.type === "page_state");
    expect(pages.length).toBeGreaterThanOrEqual(4);
    expect((pages[0]!.inline as { url: string }).url).toContain("http");
    expect(detail.cases.find((c) => c.title === "Sign-in with valid credentials succeeds")?.status).toBe(
      "PASS",
    );
    // Visual comparison needs screenshots, so it is not offered.
    expect(detail.steps.some((s) => s.tool === "check_visual")).toBe(false);
  }, 120_000);
});

describe("journey 2: order flow discovery on the local demo", () => {
  it("discovers list, detail, statuses, transitions, creation, upload and download without app-specific code", async () => {
    const { state, detail, runId } = await runJourney("Discover and test the order flow.", "local");
    expect(state).toBe("COMPLETED");
    const statuses = detail.cases.map((c) => `${c.status} ${c.title}`);
    expect(statuses).toContain("PASS List page shows records");
    expect(statuses).toContain("PASS Record detail opens from the list");
    expect(statuses).toContain("PASS Creation form rejects an empty submission");
    expect(statuses).toContain("PASS Create a record with an attachment");
    expect(statuses).toContain("PASS Export downloads a file");
    // Transitions were discovered dynamically; the controlled defect (Delivered → 500) is a FAIL with a 5xx note.
    const transitions = detail.cases.filter((c) => c.title.startsWith("State change"));
    expect(transitions.length).toBeGreaterThanOrEqual(2);
    const failed = transitions.find((c) => c.status === "FAIL");
    expect(failed?.title).toMatch(/Delivered/);
    expect(failed?.actual).toMatch(/5xx/);
    expect(failed?.failureClassification).toBe("PRODUCT_DEFECT");
    expect(detail.discoveries.some((d) => d.kind === "states" && /Pending/.test(d.title))).toBe(true);
    // Upload reached the server, download was quarantined and analysed.
    expect(demo.state.orders.some((o) => o.customer.startsWith("QA-AUTO") && o.attachment)).toBe(true);
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.downloads[0]).toMatchObject({ filename: "orders-export.csv", state: "quarantined" });
    expect(json.reconciliation.ok).toBe(true);
    expect(json.createdTestData.length).toBe(1);
    expect(json.totals.total).toBe(detail.cases.length);
  }, 180_000);
});

describe("action modes chosen by the user", () => {
  it("read-only on a local target changes nothing, and the report says why", async () => {
    const reuse = await setup("local", true, "/", "read_only");
    const { state, detail, runId } = await runJourney(
      "Discover and test the order flow.",
      "local",
      undefined,
      undefined,
      "/",
      reuse,
    );
    expect(state).toBe("COMPLETED");
    expect(detail.actionMode).toBe("read_only");
    // No order changed state and nothing was created, though the target is local.
    expect(demo.state.orders.find((o) => o.id === "ORD-1001")!.status).toBe("Pending");
    expect(demo.state.orders.every((o) => !o.customer.startsWith("QA-AUTO"))).toBe(true);
    expect(detail.steps.some((s) => s.policyDecision === "deny")).toBe(true);
    expect(detail.cases.filter((c) => /creat/i.test(c.title)).every((c) => c.status === "SKIPPED")).toBe(
      true,
    );
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.safety.actionMode).toBe("read_only");
    expect(json.safety.actionPolicy).toMatch(/^Read-only/);
    expect(json.reconciliation.ok).toBe(true);
  }, 180_000);

  it("ask first on a local target waits for approval, and a rejected change is skipped", async () => {
    const reuse = await setup("local", true, "/", "ask");
    const { state, detail, approvals } = await runJourney(
      "Discover and test the order flow.",
      "local",
      (r) => (r.risk === "download" ? "allow_once" : "reject"),
      undefined,
      "/",
      reuse,
    );
    expect(state).toBe("COMPLETED");
    expect(detail.actionMode).toBe("ask");
    expect(approvals.some((a) => a.risk === "mutate" || a.risk === "upload")).toBe(true);
    expect(demo.state.orders.find((o) => o.id === "ORD-1001")!.status).toBe("Pending");
    expect(demo.state.orders.every((o) => !o.customer.startsWith("QA-AUTO"))).toBe(true);
  }, 180_000);

  it("auto on a production-classified target never stops to ask", async () => {
    const reuse = await setup("production", true, "/", "autonomous");
    const { state, detail, approvals, runId } = await runJourney(
      "Discover and test the order flow.",
      "production",
      () => "reject",
      undefined,
      "/",
      reuse,
    );
    expect(state).toBe("COMPLETED");
    expect(detail.actionMode).toBe("autonomous");
    expect(approvals).toEqual([]);
    expect(detail.steps.some((s) => s.policyDecision === "require_approval")).toBe(false);
    // Changes went through without asking.
    expect(demo.state.orders.some((o) => o.customer.startsWith("QA-AUTO"))).toBe(true);
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.safety.actionMode).toBe("autonomous");
    expect(json.reconciliation.ok).toBe(true);
  }, 180_000);

  it("without a stored account, the agent asks for sign-in details and uses them by reference only", async () => {
    const reuse = await setup("local", false, "/", undefined, false);
    const { state, detail, updates, repos, runId } = await runJourney(
      "Test the complete login flow and give me a report.",
      "local",
      undefined,
      undefined,
      "/",
      reuse,
    );
    expect(state).toBe("COMPLETED");
    const asked = updates.filter((u) => u.type === "user_input");
    expect(asked.some((u) => u.type === "user_input" && u.request?.kind === "credentials")).toBe(true);
    expect(detail.cases.some((c) => c.status === "PASS" && /valid|success/i.test(c.title))).toBe(true);
    const dump = JSON.stringify(await repos.events.list(runId)) + JSON.stringify(detail);
    expect(dump).not.toContain("Correct-Horse-9");
  }, 180_000);
});

describe("journey 2 on a production-classified environment", () => {
  it("asks before mutations, and a rejection becomes SKIPPED with no data changed", async () => {
    const { state, detail, approvals } = await runJourney(
      "Discover and test the order flow.",
      "production",
      (r) => (r.risk === "download" ? "allow_once" : "reject"),
    );
    expect(state).toBe("COMPLETED");
    // Default production scope is read-only audit: mutations are denied outright, not even asked.
    expect(detail.scope).toBe("read_only_audit");
    const transition = detail.cases.find((c) => c.title.startsWith("State change"));
    expect(transition?.status).toBe("SKIPPED");
    expect(demo.state.orders.find((o) => o.id === "ORD-1001")!.status).toBe("Pending");
    expect(demo.state.orders.every((o) => !o.customer.startsWith("QA-AUTO"))).toBe(true);
    expect(detail.steps.some((s) => s.policyDecision === "deny")).toBe(true);
    // Creation cases were not attempted because of scope: SKIPPED with a policy basis, never BLOCKED or PASS.
    const creation = detail.cases.filter((c) => /creat/i.test(c.title));
    expect(creation.length).toBe(2);
    expect(creation.every((c) => c.status === "SKIPPED")).toBe(true);
    expect(detail.cases.some((c) => c.status === "PASS" && c.title === "Export downloads a file")).toBe(true);
    // Download needed approval in production.
    expect(approvals.some((a) => a.risk === "download")).toBe(true);
  }, 180_000);
});

/**
 * Real-model validation. Skipped unless SQA_LIVE_ANTHROPIC_KEY is set, because it spends money. Budgets cap the worst
 * case at about 1.2M input + 60k output tokens per journey. A real model's case titles vary, so this checks the
 * invariants that must hold for any model: the run ends, statuses reconcile, nothing secret leaks, production stays
 * unchanged, and the OTP was entered by the (simulated) human.
 */
const liveKey = process.env.SQA_LIVE_ANTHROPIC_KEY;
const liveModel = process.env.SQA_LIVE_MODEL ?? "claude-opus-5-5";
/** Optional Anthropic-compatible gateway; without it the first-party API is used. */
const liveBaseUrl = process.env.SQA_LIVE_ANTHROPIC_BASE_URL || null;
const liveBudgets = {
  maxModelTurns: 60,
  maxInputTokens: 1_200_000,
  maxOutputTokens: 60_000,
  maxRunMs: 20 * 60_000,
};

function liveProvider(): Live {
  return {
    label: `Anthropic (${liveModel})${liveBaseUrl ? " via gateway" : ""}`,
    budgets: liveBudgets,
    provider: createProvider(
      {
        id: "live",
        displayName: "live",
        type: "anthropic",
        baseUrl: liveBaseUrl,
        model: liveModel,
        apiKeyRef: null,
        customHeaders: {},
        timeoutMs: 180_000,
        maxRetries: 2,
        capabilityOverrides: {},
      },
      liveKey,
    ),
  };
}

/** Prints the run's event trail so a failed live run can be diagnosed from the log. */
async function trailOf(repos: Awaited<ReturnType<typeof setup>>["repos"], runId: string) {
  for (const e of await repos.events.list(runId)) {
    const p = e.payload as Record<string, unknown>;
    const brief = JSON.stringify(p).slice(0, 220);
    console.log(`[live] ${e.type} ${brief}`);
  }
}

function usageOf(updates: RunUpdate[]) {
  const u = updates.filter((x) => x.type === "usage").at(-1) as
    | { inputTokens: number; outputTokens: number }
    | undefined;
  console.log(`[live] ${liveModel}: ${u?.inputTokens ?? 0} input, ${u?.outputTokens ?? 0} output tokens`);
}

describe.skipIf(!liveKey)("live model: journeys on the local demo and simulated production", () => {
  it(
    "login journey: completes honestly, pauses for OTP, leaks nothing",
    async () => {
      const { state, detail, updates, repos, runId } = await runJourney(
        "Test the complete login flow and give me a report.",
        "local",
        undefined,
        liveProvider(),
      );
      usageOf(updates);
      await trailOf(repos, runId);
      console.log(
        "[live] cases:",
        detail.cases.map((c) => `${c.status} ${c.title}`),
      );
      expect(state).toBe("COMPLETED");
      expect(detail.cases.length).toBeGreaterThan(0);
      expect(updates.some((u) => u.type === "user_input" && u.request?.kind === "otp")).toBe(true);
      const all = JSON.stringify(detail) + JSON.stringify(await repos.events.list(runId));
      expect(all).not.toContain("Correct-Horse-9");
      expect(all).not.toContain(demo.state.lastOtp.get("qa.user@example.test") ?? "no-otp");
      const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
      expect(json.reconciliation.ok).toBe(true);
    },
    25 * 60_000,
  );

  it(
    "order flow on production: read-only, nothing changed, reconciled",
    async () => {
      const { state, detail, updates, repos, runId } = await runJourney(
        "Discover and test the order flow.",
        "production",
        (r) => (r.risk === "download" ? "allow_once" : "reject"),
        liveProvider(),
      );
      usageOf(updates);
      await trailOf(repos, runId);
      console.log(
        "[live] cases:",
        detail.cases.map((c) => `${c.status} ${c.title}`),
      );
      expect(state).toBe("COMPLETED");
      expect(demo.state.orders.find((o) => o.id === "ORD-1001")!.status).toBe("Pending");
      expect(demo.state.orders.every((o) => !o.customer.startsWith("QA-AUTO"))).toBe(true);
      const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
      expect(json.reconciliation.ok).toBe(true);
    },
    25 * 60_000,
  );

  it(
    "login journey as a QA team: members keep to their tools, the reviewer records every verdict",
    async () => {
      const { state, detail, updates, repos, runId } = await runJourney(
        "Test the complete login flow and give me a report.",
        "local",
        undefined,
        liveProvider(),
        "/",
        undefined,
        undefined,
        "team",
      );
      usageOf(updates);
      await trailOf(repos, runId);
      await teamSummary(repos, runId);
      expect(state).toBe("COMPLETED");
      expect(detail.agents).toBe("team");
      expect(detail.cases.length).toBeGreaterThan(0);
      const calls = await callsByMember(repos, runId);
      const by = (tool: string) => new Set(calls.filter((c) => c.tool === tool).map((c) => c.agent));
      // Ownership is enforced by the runtime, so a verdict can only come from the reviewer.
      for (const a of by("test_record_result")) expect(a).toBe("reviewer");
      expect((await repos.events.byType(runId, "agent_turn")).length).toBeGreaterThan(0);
      const all = JSON.stringify(detail) + JSON.stringify(await repos.events.list(runId));
      expect(all).not.toContain("Correct-Horse-9");
      const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
      expect(json.reconciliation.ok).toBe(true);
    },
    25 * 60_000,
  );
});

/** Which member made each tool call, read back from the checkpointed transcript. */
async function callsByMember(repos: import("@sqa/storage").Repositories, runId: string) {
  const messages = (await repos.events.byType(runId, "transcript")).flatMap(
    (e) => (e.payload as { messages: import("@sqa/shared").AgentMessage[] }).messages,
  );
  const calls: { agent: string; tool: string }[] = [];
  for (const m of messages)
    if (m.role === "assistant")
      for (const c of m.toolCalls ?? []) calls.push({ agent: m.agent ?? "", tool: c.name });
  return calls;
}

/** Prints turns per member, handoffs and rejected calls, to compare a team run with one agent. */
async function teamSummary(repos: import("@sqa/storage").Repositories, runId: string) {
  const calls = await callsByMember(repos, runId);
  const perMember: Record<string, number> = {};
  for (const c of calls) perMember[c.agent] = (perMember[c.agent] ?? 0) + 1;
  const handoffs = (await repos.events.byType(runId, "agent_turn")).length;
  const rejected = (await repos.events.byType(runId, "tool_rejected")).length;
  console.log(
    `[live] team calls per member ${JSON.stringify(perMember)}, ${handoffs} turns, ${rejected} rejected`,
  );
}

/**
 * The same live journeys through LangChain's ChatAnthropic, against the same key and base URL. Skipped unless
 * SQA_LIVE_ANTHROPIC_KEY is set. Runs as a QA team, so it covers both LangChain parts at once: the model through
 * `LangChainProvider` and the turn order through the LangGraph router.
 */
describe.skipIf(!liveKey)("live model through LangChain: QA team on the local demo", () => {
  it(
    "login journey: the LangChain provider drives the team, verdicts come only from the reviewer, nothing leaks",
    async () => {
      const live = liveProvider();
      const { state, detail, updates, repos, runId } = await runJourney(
        "Test the complete login flow and give me a report.",
        "local",
        undefined,
        live,
        "/",
        undefined,
        undefined,
        "team",
      );
      usageOf(updates);
      await trailOf(repos, runId);
      await teamSummary(repos, runId);
      expect(state).toBe("COMPLETED");
      expect(detail.cases.length).toBeGreaterThan(0);
      expect(detail.steps.some((s) => s.tool.startsWith("browser_"))).toBe(true);
      for (const c of await callsByMember(repos, runId))
        if (c.tool === "test_record_result") expect(c.agent).toBe("reviewer");
      const all = JSON.stringify(detail) + JSON.stringify(await repos.events.list(runId));
      expect(all).not.toContain("Correct-Horse-9");
      const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
      expect(json.reconciliation.ok).toBe(true);
    },
    25 * 60_000,
  );
});

describe("crash recovery", () => {
  it("resumes an interrupted login run from its checkpointed transcript and finishes it honestly", async () => {
    const { repos, credentials, project, env } = await setup("local");
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    let sessionRef: import("@sqa/browser-runtime").BrowserSession | undefined;
    const base = {
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "mock",
      providerLabel: "Deterministic mock (mock-sqa-1)",
      system: SYSTEM_PROMPT,
      goal: "Test the complete login flow and give me a report.",
      human: human(() => sessionRef!, []),
      fixtures: (c: { sandboxDir: string; environmentKind: string; destinationHost: () => string }) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k: string) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p: string, f: string, m: string) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    };

    // First process: the model stops answering after a few turns, as if the app was killed mid-run.
    const mock = new MockProvider();
    let turns = 0;
    let crashed!: () => void;
    const crash = new Promise<void>((r) => {
      crashed = r;
    });
    const dying: import("@sqa/shared").ModelProvider = {
      id: "mock",
      getCapabilities: () => mock.getCapabilities(),
      testConnection: () => mock.testConnection(),
      cancel: async () => undefined,
      continueResponse: (r) => mock.continueResponse(r),
      createResponse: (r) => {
        if (++turns <= 4) return mock.createResponse(r);
        crashed();
        return new Promise(() => undefined);
      },
    };
    const first = await createRun({ ...base, provider: dying, host: await ChromiumTestHost.launch() });
    sessionRef = first.session;
    void first.runtime.run();
    await crash;
    await first.dispose();
    const runId = first.run.id;
    expect((await repos.runs.get(runId))?.endedAt).toBeNull();
    expect((await repos.events.byType(runId, "transcript")).length).toBeGreaterThan(0);
    const stepsBefore = (await repos.runs.detail(runId))!.steps.length;

    // Second process: resume the same run record.
    const second = await createRun({
      ...base,
      resumeRunId: runId,
      provider: new MockProvider(),
      host: await ChromiumTestHost.launch(),
    });
    sessionRef = second.session;
    expect(second.run.id).toBe(runId);
    const state = await second.runtime.run();
    await second.dispose();

    expect(state).toBe("COMPLETED");
    const detail = (await repos.runs.detail(runId))!;
    expect(detail.steps.length).toBeGreaterThan(stepsBefore);
    // The plan made before the crash was kept, not recreated.
    expect(detail.suites.length).toBe(1);
    expect(Object.fromEntries(detail.cases.map((c) => [c.title, c.status]))).toEqual({
      "Sign-in with empty fields is rejected": "PASS",
      "Sign-in with a wrong password is rejected": "PASS",
      "Sign-in with valid credentials succeeds": "PASS",
      "Sign out returns to the sign-in page": "PASS",
    });
    expect((await repos.events.byType(runId, "recovered")).length).toBe(1);
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.reconciliation.ok).toBe(true);
  }, 180_000);
});

describe("QA team: planner, executor and reviewer", () => {
  /** Which member took each tool call, read back from the checkpointed transcript. */
  async function turnsByMember(repos: import("@sqa/storage").Repositories, runId: string) {
    const messages = (await repos.events.byType(runId, "transcript")).flatMap(
      (e) => (e.payload as { messages: import("@sqa/shared").AgentMessage[] }).messages,
    );
    const calls: { agent: string; tool: string }[] = [];
    for (const m of messages)
      if (m.role === "assistant")
        for (const c of m.toolCalls ?? []) calls.push({ agent: m.agent ?? "", tool: c.name });
    return calls;
  }

  it("splits the login journey by role: the reviewer, not the executor, records every verdict", async () => {
    const { state, detail, updates, repos, runId } = await runJourney(
      "Test the complete login flow and give me a report.",
      "local",
      undefined,
      undefined,
      "/",
      undefined,
      undefined,
      "team",
    );
    expect(state).toBe("COMPLETED");
    expect(detail.agents).toBe("team");
    // Same outcome as the single agent.
    expect(Object.fromEntries(detail.cases.map((c) => [c.title, c.status]))).toEqual({
      "Sign-in with empty fields is rejected": "PASS",
      "Sign-in with a wrong password is rejected": "PASS",
      "Sign-in with valid credentials succeeds": "PASS",
      "Sign out returns to the sign-in page": "PASS",
    });
    const calls = await turnsByMember(repos, runId);
    // Every turn belongs to a member, and each tool was called only by a member that owns it.
    expect(calls.every((c) => ["planner", "executor", "reviewer"].includes(c.agent))).toBe(true);
    const by = (tool: string) => new Set(calls.filter((c) => c.tool === tool).map((c) => c.agent));
    expect(by("test_create_case")).toEqual(new Set(["planner"]));
    expect(by("test_record_result")).toEqual(new Set(["reviewer"]));
    expect(by("control_complete")).toEqual(new Set(["reviewer"]));
    expect([...by("browser_click")].every((a) => a !== "reviewer")).toBe(true);
    // Handoffs went through the router, are logged, and show in the chat.
    const turns = (await repos.events.byType(runId, "agent_turn")).map(
      (e) => e.payload as { from: string; to: string },
    );
    expect(turns[0]).toMatchObject({ from: "planner", to: "executor" });
    expect(turns.some((t) => t.from === "executor" && t.to === "reviewer")).toBe(true);
    expect(turns.some((t) => t.from === "reviewer" && t.to === "executor")).toBe(true);
    expect(updates.some((u) => u.type === "message" && /^Planner → Executor/.test(u.text))).toBe(true);
    // Handoffs are not steps on the target: they never reach the step log or the policy engine.
    expect(detail.steps.some((s) => s.tool === "agent_handoff")).toBe(false);
    // The OTP pause still reaches the user, and nothing secret is stored.
    expect(updates.some((u) => u.type === "user_input" && u.request?.kind === "otp")).toBe(true);
    expect(JSON.stringify(detail) + JSON.stringify(await repos.events.list(runId))).not.toContain(
      "Correct-Horse-9",
    );
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.reconciliation.ok).toBe(true);
    expect(json.totals).toMatchObject({ PASS: 4, total: 4 });
  }, 180_000);

  it("runs the order flow with the same results as one agent, including the controlled defect", async () => {
    const { state, detail, repos, runId } = await runJourney(
      "Discover and test the order flow.",
      "local",
      undefined,
      undefined,
      "/",
      undefined,
      undefined,
      "team",
    );
    expect(state).toBe("COMPLETED");
    const statuses = detail.cases.map((c) => `${c.status} ${c.title}`);
    expect(statuses).toContain("PASS List page shows records");
    expect(statuses).toContain("PASS Create a record with an attachment");
    expect(statuses).toContain("PASS Export downloads a file");
    const failed = detail.cases.find((c) => c.status === "FAIL");
    expect(failed?.title).toMatch(/Delivered/);
    expect(failed?.failureClassification).toBe("PRODUCT_DEFECT");
    const calls = await turnsByMember(repos, runId);
    expect(new Set(calls.filter((c) => c.tool === "test_record_result").map((c) => c.agent))).toEqual(
      new Set(["reviewer"]),
    );
    // The upload ran through the executor and the policy engine like any other step.
    const upload = detail.steps.find((s) => s.tool === "file_upload");
    expect(upload?.policyDecision).toBe("allow");
    expect(calls.find((c) => c.tool === "file_upload")?.agent).toBe("executor");
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.reconciliation.ok).toBe(true);
  }, 240_000);

  it("resumes an interrupted team run with the member whose turn it was", async () => {
    const { repos, credentials, project, env } = await setup("local");
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    let sessionRef: import("@sqa/browser-runtime").BrowserSession | undefined;
    const base = {
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "mock",
      providerLabel: "Deterministic mock (mock-sqa-1)",
      system: SYSTEM_PROMPT,
      goal: "Test the complete login flow and give me a report.",
      human: human(() => sessionRef!, []),
      fixtures: (c: { sandboxDir: string; environmentKind: string; destinationHost: () => string }) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k: string) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p: string, f: string, m: string) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    };
    // The model stops answering on the executor's second turn, as if the app was killed mid-case.
    const mock = new MockProvider();
    let executorTurns = 0;
    let crashed!: () => void;
    const crash = new Promise<void>((r) => {
      crashed = r;
    });
    const dying: import("@sqa/shared").ModelProvider = {
      id: "mock",
      getCapabilities: () => mock.getCapabilities(),
      testConnection: () => mock.testConnection(),
      continueResponse: (r) => mock.continueResponse(r),
      createResponse: (r) => {
        if (r.context.agent?.role !== "executor" || ++executorTurns <= 1) return mock.createResponse(r);
        crashed();
        return new Promise(() => undefined);
      },
    };
    const first = await createRun({
      ...base,
      agents: "team",
      provider: dying,
      host: await ChromiumTestHost.launch(),
    });
    sessionRef = first.session;
    void first.runtime.run();
    await crash;
    await first.dispose();
    const runId = first.run.id;

    // Resumed without naming the setup: the run keeps its team, and the executor carries on.
    const roles: string[] = [];
    const watching: import("@sqa/shared").ModelProvider = {
      ...mock,
      id: "mock",
      getCapabilities: () => mock.getCapabilities(),
      testConnection: () => mock.testConnection(),
      continueResponse: (r) => mock.continueResponse(r),
      createResponse: (r) => {
        roles.push(r.context.agent?.role ?? "none");
        return mock.createResponse(r);
      },
    };
    const second = await createRun({
      ...base,
      resumeRunId: runId,
      provider: watching,
      host: await ChromiumTestHost.launch(),
    });
    sessionRef = second.session;
    expect(second.agents).toBe("team");
    const state = await second.runtime.run();
    await second.dispose();
    expect(state).toBe("COMPLETED");
    expect(roles[0]).toBe("executor");
    expect(roles).toContain("reviewer");
    const detail = (await repos.runs.detail(runId))!;
    expect(detail.cases.every((c) => c.status === "PASS")).toBe(true);
    expect(detail.suites.length).toBe(1);
  }, 240_000);

  it("rejects a tool the member does not own and names the member that does", async () => {
    // A model that, as the planner, tries to record a result: rejected without running, then it hands off.
    const mock = new MockProvider();
    let tried = false;
    const eager: import("@sqa/shared").ModelProvider = {
      id: "mock",
      getCapabilities: () => mock.getCapabilities(),
      testConnection: () => mock.testConnection(),
      continueResponse: (r) => mock.continueResponse(r),
      createResponse: async (r) => {
        if (!tried && r.context.agent?.role === "planner") {
          tried = true;
          return {
            type: "tool_calls",
            calls: [
              {
                id: "eager-1",
                name: "test_finish",
                arguments: { summary: "Finishing early" },
              },
            ],
          };
        }
        return mock.createResponse(r);
      },
    };
    const { state, repos, runId } = await runJourney(
      "Test the complete login flow and give me a report.",
      "local",
      undefined,
      undefined,
      "/",
      undefined,
      eager,
      "team",
    );
    expect(state).toBe("COMPLETED");
    const messages = (await repos.events.byType(runId, "transcript")).flatMap(
      (e) => (e.payload as { messages: import("@sqa/shared").AgentMessage[] }).messages,
    );
    const result = messages
      .flatMap((m) => (m.role === "tool" ? m.results : []))
      .find((r) => r.callId === "eager-1");
    expect(result).toMatchObject({ ok: false });
    expect(result?.error).toMatch(/not one of the planner's tools; it belongs to the reviewer/);
    expect((await repos.events.byType(runId, "finish_requested")).length).toBe(1);
  }, 180_000);
});

describe("quality checks journey", () => {
  beforeAll(() => {
    journeyScreenshots = true;
  });
  afterAll(() => {
    journeyScreenshots = false;
  });
  it("audits accessibility in the isolated world, records visual baselines and timings, and fails the defect", async () => {
    const first = await runJourney(
      "Check accessibility, visual appearance and performance of the help pages.",
      "production",
      undefined,
      undefined,
      "/help",
    );
    expect(first.state).toBe("COMPLETED");
    const byTitle = Object.fromEntries(first.detail.cases.map((c) => [c.title, c]));
    // The controlled defect (an image without alt text) fails its page; the contact page passes.
    expect(byTitle["Quality of /help"]?.status).toBe("FAIL");
    expect(byTitle["Quality of /help"]?.actual).toMatch(/image-alt/);
    expect(byTitle["Quality of /help/contact"]?.status).toBe("PASS");
    const types = first.detail.evidence.map((e) => e.type);
    expect(types).toContain("accessibility");
    expect(types).toContain("performance");
    expect(types).toContain("visual_diff");
    // Read-only checks run in production without approval and change nothing.
    expect(first.approvals).toEqual([]);
    const visual = first.detail.evidence.filter((e) => e.type === "visual_diff" && e.inline);
    expect(visual.every((e) => (e.inline as { outcome: string }).outcome === "baseline_created")).toBe(true);
    const json = JSON.parse(readFileSync(join(dir, "reports", first.runId, "report.json"), "utf8"));
    expect(json.reconciliation.ok).toBe(true);
  }, 180_000);
});

describe("regression export", () => {
  it("exports passed cases as a Playwright test that passes against the demo, without secrets", async () => {
    const { runId, detail } = await runJourney("Test the complete login flow and give me a report.", "local");
    const spec = readFileSync(join(dir, "reports", runId, "regression.spec.ts"), "utf8");
    expect(spec).not.toContain("Correct-Horse-9");
    expect(spec).not.toContain("qa.user@example.test");
    expect(spec).toMatch(/getByRole\(/);
    expect(spec).not.toMatch(/"e\d+"/);
    // Cases that needed the one-time code can't be replayed unattended; they are listed, not silently dropped.
    expect(spec).toMatch(/Not exported: Sign-in with valid credentials succeeds — .*one-time code/);
    expect(detail.reports.map((r) => r.format)).toContain("playwright");

    // Run the generated file with Playwright Test against a fresh demo (no OTP so the replay is unattended).
    const fresh = await startDemoTarget({ otp: false });
    try {
      // Inside the package so the generated file resolves @playwright/test like a user's project would.
      const work = mkdtempSync(join(import.meta.dirname, ".regression-"));
      writeFileSync(join(work, "regression.spec.ts"), spec);
      writeFileSync(
        join(work, "playwright.config.ts"),
        'export default { testDir: ".", reporter: "line" };\n',
      );
      // Async spawn: the demo server runs in this process and must keep serving while Playwright runs.
      const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [require.resolve("@playwright/test/cli"), "test", "-c", join(work, "playwright.config.ts")],
          {
            cwd: work,
            env: {
              ...process.env,
              SQA_BASE_URL: `${fresh.url}/`,
              SQA_CHROMIUM_PATH: findChromium(),
              SQA_SECRET_DEMO_USERNAME: "qa.user@example.test",
              SQA_SECRET_DEMO_PASSWORD: "Correct-Horse-9",
            },
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => {
          stdout += d;
        });
        child.stderr.on("data", (d) => {
          stderr += d;
        });
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      if (r.status !== 0) console.log(`${r.stdout}\n${r.stderr}`.slice(0, 4000));
      expect(r.stdout + r.stderr).toMatch(/\d+ passed/);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      rmSync(work, { recursive: true, force: true });
    } finally {
      await fresh.close();
    }
  }, 240_000);
});

describe("API tool through the runtime", () => {
  it("is offered only when enabled; GET runs in production, writes and other hosts are denied", async () => {
    const { repos, credentials, project, env } = await setup("production");
    await repos.toolSettings.set(project.id, { enabled: ["api_request"], disabled: [] });
    const script: import("@sqa/shared").ToolCall[][] = [
      [
        {
          id: "a1",
          name: "api_request",
          arguments: { method: "GET", url: `${demo.url}/api/widgets/recent-activity` },
        },
      ],
      [
        {
          id: "a2",
          name: "api_request",
          arguments: { method: "POST", url: `${demo.url}/api/orders`, json: { x: 1 } },
        },
      ],
      [
        {
          id: "a3",
          name: "api_request",
          arguments: { method: "GET", url: "https://other.example.invalid/x" },
        },
      ],
      [{ id: "a4", name: "control_complete", arguments: { summary: "API checks done" } }],
    ];
    let turn = 0;
    const offered: string[][] = [];
    const scripted: import("@sqa/shared").ModelProvider = {
      id: "scripted",
      getCapabilities: () => new MockProvider().getCapabilities(),
      testConnection: () => new MockProvider().testConnection(),
      cancel: async () => undefined,
      continueResponse: async () => ({ type: "completion", summary: "x" }),
      createResponse: async (r) => {
        offered.push(r.tools.map((t) => t.name));
        const calls = script[turn++];
        return calls ? { type: "tool_calls", calls } : { type: "completion", summary: "done" };
      },
    };
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    const r = await createRun({
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "scripted",
      providerLabel: "scripted",
      provider: scripted,
      system: SYSTEM_PROMPT,
      goal: "Check the API.",
      host: await ChromiumTestHost.launch(),
      human: { approve: async () => "reject", userInput: async () => ({ completed: true }) },
      fixtures: (c) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p, f, m) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    });
    await r.runtime.run();
    await r.dispose();
    expect(offered[0]).toContain("api_request");
    expect(offered[0]).not.toContain("db_query");
    const steps = (await repos.runs.detail(r.run.id))!.steps;
    const byCall = (n: number) => steps.filter((s) => s.tool === "api_request")[n]!;
    expect(byCall(0)).toMatchObject({ policyDecision: "allow", ok: true });
    expect(byCall(1).policyDecision).toBe("deny");
    expect(byCall(2).policyDecision).toBe("deny");
    const api = (await repos.runs.detail(r.run.id))!.evidence.filter((e) => e.type === "api_response");
    expect(api).toHaveLength(1);
    expect((api[0]!.inline as { response: { status: number } }).response.status).toBe(503);
  }, 120_000);
});

describe("finishing", () => {
  it("pushes back when the agent finishes with cases that have no result, then lets it finish", async () => {
    const { repos, credentials, project, env } = await setup("local");
    const errors: string[] = [];
    let turn = 0;
    const scripted: import("@sqa/shared").ModelProvider = {
      id: "scripted",
      getCapabilities: () => new MockProvider().getCapabilities(),
      testConnection: () => new MockProvider().testConnection(),
      cancel: async () => undefined,
      continueResponse: async () => ({ type: "completion", summary: "x" }),
      createResponse: async (r) => {
        const results = r.messages.flatMap((m) => (m.role === "tool" ? m.results : []));
        const out = (id: string) =>
          results.find((x) => x.callId === id)?.output as { id: string } | undefined;
        for (const x of results) if (!x.ok && x.error && !errors.includes(x.error)) errors.push(x.error);
        const t = turn++;
        const calls: import("@sqa/shared").ToolCall[][] = [
          [{ id: "s", name: "test_create_suite", arguments: { title: "Orders" } }],
          [
            {
              id: "c",
              name: "test_create_case",
              arguments: {
                suiteId: out("s")?.id,
                title: "Print receipt",
                objective: "Print",
                expected: "Prints",
              },
            },
          ],
          [{ id: "f1", name: "test_finish", arguments: { summary: "Done early" } }],
          [
            {
              id: "n",
              name: "test_mark_not_tested",
              arguments: { caseId: out("c")?.id, reason: "printer out of scope" },
            },
          ],
          [{ id: "f2", name: "test_finish", arguments: { summary: "Done" } }],
          [{ id: "done", name: "control_complete", arguments: { summary: "Done" } }],
        ];
        const next = calls[t];
        return next ? { type: "tool_calls", calls: next } : { type: "completion", summary: "done" };
      },
    };
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    const r = await createRun({
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "scripted",
      providerLabel: "scripted",
      provider: scripted,
      system: SYSTEM_PROMPT,
      goal: "Test printing.",
      host: await ChromiumTestHost.launch(),
      human: { approve: async () => "reject", userInput: async () => ({ completed: true }) },
      fixtures: (c) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p, f, m) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    });
    expect(await r.runtime.run()).toBe("COMPLETED");
    await r.dispose();
    expect(errors).toEqual([
      expect.stringMatching(/^not finished: .* 1 case\(s\) have no result yet: .*"Print receipt"/),
    ]);
    const detail = (await repos.runs.detail(r.run.id))!;
    expect(detail.cases.map((c) => [c.status, c.statusReason])).toEqual([
      ["NOT_TESTED", "printer out of scope"],
    ]);
  }, 120_000);
});

describe("a brief that lists the flows", () => {
  it("keeps the agent testing until every listed item has a case, then reports the rest as not tested", async () => {
    const { repos, credentials, project, env } = await setup("local");
    const errors: string[] = [];
    const states: string[] = [];
    let turn = 0;
    const brief = [
      "# Day pack",
      "- [ ] **F1. Print a receipt**",
      "  - Must be true: The receipt shows the order total.",
      "- [ ] **F2. Archive an order**",
      "  - Must be true: The order leaves the list.",
      "- [ ] **F3. Export orders**",
      "  - Must be true: A CSV downloads.",
      "- [ ] **F4. Search orders**",
      "  - Must be true: Matching orders are listed.",
    ].join("\n");
    const scripted: import("@sqa/shared").ModelProvider = {
      id: "scripted",
      getCapabilities: () => new MockProvider().getCapabilities(),
      testConnection: () => new MockProvider().testConnection(),
      cancel: async () => undefined,
      continueResponse: async () => ({ type: "completion", summary: "x" }),
      createResponse: async (r) => {
        const results = r.messages.flatMap((m) => (m.role === "tool" ? m.results : []));
        const out = (id: string) =>
          results.find((x) => x.callId === id)?.output as { id: string } | undefined;
        for (const x of results) if (!x.ok && x.error && !errors.includes(x.error)) errors.push(x.error);
        const last = r.messages.at(-1);
        if (last && "context" in last && last.context) states.push(last.context);
        const finish = (id: string): import("@sqa/shared").ToolCall[] => [
          { id: `${id}a`, name: "test_finish", arguments: { summary: "Done" } },
          {
            id: `${id}b`,
            name: "control_complete",
            arguments: { summary: "Done", title: "Order handling flows: local demo" },
          },
        ];
        const t = turn++;
        const calls: (import("@sqa/shared").ToolCall[] | "text")[] = [
          [{ id: "s", name: "test_create_suite", arguments: { title: "Day pack" } }],
          [
            {
              id: "c1",
              name: "test_create_case",
              arguments: {
                suiteId: out("s")?.id,
                title: "F1 Print a receipt",
                objective: "Print",
                expected: "Total shown",
              },
            },
          ],
          [
            {
              id: "n1",
              name: "test_mark_not_tested",
              arguments: { caseId: out("c1")?.id, reason: "printer out of scope" },
            },
          ],
          // Stops after one of four items: pushed back with the three missing ones.
          finish("f1"),
          // A progress note in text instead of testing does not end the run while items are missing.
          "text",
          [
            {
              id: "c2",
              name: "test_create_case",
              arguments: {
                suiteId: out("s")?.id,
                title: "F2 Archive an order",
                objective: "Archive",
                expected: "Leaves the list",
              },
            },
          ],
          // Made progress (a new case) and still incomplete: pushed back again.
          finish("f2"),
          // No progress since: allowed to finish.
          finish("f3"),
        ];
        const next = calls[t];
        if (next === "text") return { type: "assistant_message", text: "1 of 4 flows done so far." };
        return next ? { type: "tool_calls", calls: next } : { type: "completion", summary: "done" };
      },
    };
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    const r = await createRun({
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "scripted",
      providerLabel: "scripted",
      provider: scripted,
      system: SYSTEM_PROMPT,
      goal: "complete qa",
      attachments: [{ kind: "text", name: "pack.md", mediaType: "text/markdown", text: brief }],
      host: await ChromiumTestHost.launch(),
      human: { approve: async () => "reject", userInput: async () => ({ completed: true }) },
      fixtures: (c) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p, f, m) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    });
    expect(await r.runtime.run()).toBe("COMPLETED");
    await r.dispose();
    expect(turn).toBe(8);
    expect(errors[0]).toMatch(
      /^not finished: .*lists 4 items to test and 3 have no case yet: F2 Archive an order; F3/,
    );
    expect(errors.some((e) => /2 have no case yet: F3 Export orders; F4 Search orders/.test(e))).toBe(true);
    expect(states.some((c) => c.includes("Brief checklist: 4 items, 3 without a case yet: F2, F3, F4"))).toBe(
      true,
    );
    // Items never planned still appear, as not tested, so the report covers the whole brief.
    const detail = (await repos.runs.detail(r.run.id))!;
    expect(detail.cases.map((c) => [c.title, c.status])).toEqual([
      ["F1 Print a receipt", "NOT_TESTED"],
      ["F2 Archive an order", "NOT_TESTED"],
      ["F3 Export orders", "NOT_TESTED"],
      ["F4 Search orders", "NOT_TESTED"],
    ]);
    expect(detail.cases.find((c) => c.title.startsWith("F4"))!.expected).toBe("Matching orders are listed.");
    const md = renderMarkdown(buildReportModel(await reportInput(repos, r.run.id, { appVersion: "test" })));
    expect(md).toMatch(/^# Order handling flows: local demo\n/);
    expect(md).toContain("**What happened:** Not tested: testing ended before this test was reached.");
  }, 120_000);
});

/** A model that plays a fixed list of turns; `out` reads earlier results by call id. */
function scriptedProvider(
  turns: (
    out: (id: string) => Record<string, unknown> | undefined,
  ) => (import("@sqa/shared").ToolCall[] | null)[],
  errors: string[] = [],
): import("@sqa/shared").ModelProvider {
  let turn = 0;
  return {
    id: "scripted",
    getCapabilities: () => new MockProvider().getCapabilities(),
    testConnection: () => new MockProvider().testConnection(),
    cancel: async () => undefined,
    continueResponse: async () => ({ type: "completion", summary: "x" }),
    createResponse: async (r) => {
      const results = r.messages.flatMap((m) => (m.role === "tool" ? m.results : []));
      for (const x of results) if (!x.ok && x.error && !errors.includes(x.error)) errors.push(x.error);
      const out = (id: string) =>
        results.find((x) => x.callId === id)?.output as Record<string, unknown> | undefined;
      const next = turns(out)[turn++];
      return next ? { type: "tool_calls", calls: next } : { type: "completion", summary: "done" };
    },
  };
}

async function scriptedRun(
  reuse: Awaited<ReturnType<typeof setup>>,
  provider: import("@sqa/shared").ModelProvider,
  goal: string,
  human?: HumanInterface,
) {
  const { repos, credentials, project, env } = reuse;
  const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
  const r = await createRun({
    repos,
    credentials,
    dataDir: dir,
    projectId: project.id,
    environmentId: env.id,
    providerConfigId: "scripted",
    providerLabel: "scripted",
    provider,
    system: SYSTEM_PROMPT,
    goal,
    host: await ChromiumTestHost.launch(),
    human: human ?? { approve: async () => "allow_once", userInput: async () => ({ completed: true }) },
    fixtures: (c) =>
      new FixtureManager(repos.fixtures, {
        projectId: project.id,
        libraryDir: join(dir, "fixtures"),
        sandboxDir: c.sandboxDir,
        environmentKind: c.environmentKind,
        destinationHost: c.destinationHost,
      }),
    knowledge: (k) => knowledge.retriever(project.id, k),
    downloads: { analyze: (p, f, m) => analyzeFile(p, f, m) },
    log: silentLogger,
    appVersion: "test",
  });
  const state = await r.runtime.run();
  await r.dispose();
  return { state, detail: (await repos.runs.detail(r.run.id))!, runId: r.run.id };
}

describe("short-lived messages", () => {
  it("a toast shown for 800 ms before the page moves on still passes message_appeared_since, and the case PASSes", async () => {
    const reuse = await setup("local", true, "/preferences");
    const errors: string[] = [];
    let assertion: Record<string, unknown> | undefined;
    let lateText: Record<string, unknown> | undefined;
    const save = (out: (id: string) => Record<string, unknown> | undefined) =>
      ((out("open")?.observation as { elements?: { id: string; name: string }[] })?.elements ?? []).find(
        (e) => e.name === "Save preferences",
      )?.id;
    const provider = scriptedProvider((out) => {
      assertion = out("msg");
      lateText = out("late");
      return [
        [
          { id: "open", name: "browser_open", arguments: { url: `${reuse.env.baseUrl}` } },
          { id: "s", name: "test_create_suite", arguments: { title: "Preferences" } },
        ],
        [
          {
            id: "c",
            name: "test_create_case",
            arguments: {
              suiteId: out("s")?.id,
              title: "Save preferences",
              objective: "Save",
              expected: "A 'Preferences saved' message appears",
            },
          },
        ],
        [
          { id: "run", name: "test_update_case", arguments: { caseId: out("c")?.id, state: "running" } },
          { id: "click", name: "browser_click", arguments: { elementId: save(out) } },
          { id: "moved", name: "browser_wait", arguments: { urlContains: "/preferences/done", ms: 5000 } },
          { id: "ev", name: "evidence_capture", arguments: { title: "After saving" } },
        ],
        [
          // The toast is gone and the page has moved: a plain text check can no longer see it.
          {
            id: "late",
            name: "test_record_assertion",
            arguments: {
              caseId: out("c")?.id,
              description: "message still on the page",
              check: { type: "text_present", text: "Preferences saved", waitMs: 300 },
            },
          },
        ],
        [
          {
            id: "msg",
            name: "test_record_assertion",
            arguments: {
              caseId: out("c")?.id,
              description: "The saved message appeared after saving",
              check: { type: "message_appeared_since", text: "Preferences saved", since: "case_start" },
            },
          },
        ],
        [
          // The late text check failed, so PASS is refused; the tool, not the product, missed it.
          { id: "pass", name: "test_record_result", arguments: { caseId: out("c")?.id, status: "PASS" } },
        ],
        [
          {
            id: "fail",
            name: "test_record_result",
            arguments: {
              caseId: out("c")?.id,
              status: "FAIL",
              actual: "The toast had already disappeared when checked; the product works.",
              failureClassification: "AUTOMATION_DEFECT",
            },
          },
        ],
        [
          {
            id: "inc",
            name: "test_record_result",
            arguments: {
              caseId: out("c")?.id,
              status: "INCONCLUSIVE",
              toolIssue: "a text check made after the page moved on could not see the message",
            },
          },
        ],
        [
          { id: "f", name: "test_finish", arguments: { summary: "Done" } },
          { id: "done", name: "control_complete", arguments: { summary: "Done" } },
        ],
      ];
    }, errors);
    const { state, detail } = await scriptedRun(reuse, provider, "test saving preferences");
    expect(state).toBe("COMPLETED");
    expect(lateText).toMatchObject({ passed: false });
    expect(assertion).toMatchObject({ passed: true, actual: 'appeared: "Preferences saved"' });
    expect(errors.some((e) => /PASS is not allowed while an assertion failed/.test(e))).toBe(true);
    expect(
      errors.some((e) => /FAIL is not allowed when the actual result says the product behaved/.test(e)),
    ).toBe(true);
    expect(detail.cases[0]!.status).toBe("INCONCLUSIVE");
  }, 120_000);

  it("with only message_appeared_since, the same flow ends PASS", async () => {
    const reuse = await setup("local", true, "/preferences");
    const provider = scriptedProvider((out) => {
      const save = (
        (out("open")?.observation as { elements?: { id: string; name: string }[] })?.elements ?? []
      ).find((e) => e.name === "Save preferences")?.id;
      return [
        [
          { id: "open", name: "browser_open", arguments: { url: reuse.env.baseUrl } },
          { id: "s", name: "test_create_suite", arguments: { title: "Preferences" } },
        ],
        [
          {
            id: "c",
            name: "test_create_case",
            arguments: {
              suiteId: out("s")?.id,
              title: "Save preferences",
              objective: "Save",
              expected: "Saved message",
            },
          },
        ],
        [
          { id: "run", name: "test_update_case", arguments: { caseId: out("c")?.id, state: "running" } },
          { id: "click", name: "browser_click", arguments: { elementId: save } },
          { id: "moved", name: "browser_wait", arguments: { urlContains: "/preferences/done", ms: 5000 } },
          { id: "ev", name: "evidence_capture", arguments: { title: "After saving" } },
          {
            id: "msg",
            name: "test_record_assertion",
            arguments: {
              caseId: out("c")?.id,
              description: "The saved message appeared",
              check: { type: "message_appeared_since", text: "preferences saved", since: "case_start" },
            },
          },
          {
            id: "url",
            name: "test_record_assertion",
            arguments: {
              caseId: out("c")?.id,
              description: "The page moved on",
              check: { type: "url_contains", value: "/preferences/done" },
            },
          },
          { id: "pass", name: "test_record_result", arguments: { caseId: out("c")?.id, status: "PASS" } },
        ],
        [
          { id: "f", name: "test_finish", arguments: { summary: "Done" } },
          { id: "done", name: "control_complete", arguments: { summary: "Done" } },
        ],
      ];
    });
    const { state, detail } = await scriptedRun(reuse, provider, "test saving preferences");
    expect(state).toBe("COMPLETED");
    expect(detail.cases[0]!.status).toBe("PASS");
  }, 120_000);
});

describe("a brief that names two sites", () => {
  it("allows both hosts, checks them before planning, and tests each with no case skipped for its domain", async () => {
    demo = await startDemoTarget({ otp: false });
    const repos = createRepositories(storage.db);
    const credentials = new MemoryCredentialStore();
    const project = await repos.projects.create({ name: "Two sites" });
    const merchant = `http://merchant.localhost:${demo.port}/preferences`;
    const shop = `http://shop1.store.localhost:${demo.port}/storefront`;
    const goal = `QA the merchant dashboard at ${merchant} and the storefront at ${shop}.`;
    // The same resolution the composer uses: every host the brief writes is allowed.
    const target = briefTarget([goal])!;
    const env = await repos.projects.addEnvironment({
      projectId: project.id,
      name: target.name,
      baseUrl: target.baseUrl,
      kind: target.kind,
      allowedDomains: target.allowedDomains,
      credentialRefs: {},
      qaRecordPrefixes: [],
      actionMode: null,
    });
    await FixtureManager.ensureBuiltins(repos.fixtures, join(dir, "fixtures"));
    const asked: string[] = [];
    const { state, detail, runId } = await scriptedRun(
      { repos, credentials, project, env },
      new MockProvider(),
      goal,
      {
        approve: async () => "allow_once",
        userInput: async (r) => {
          asked.push(r.kind);
          return { completed: true };
        },
      },
    );
    expect(state).toBe("COMPLETED");
    expect(env.allowedDomains).toEqual(["merchant.localhost", "shop1.store.localhost"]);
    expect(asked).toEqual([]);
    const preflight = (await repos.events.byType(runId, "preflight"))[0]!.payload as {
      results: { url: string; ok: boolean }[];
    };
    expect(preflight.results.map((r) => [r.url, r.ok])).toEqual([
      [merchant, true],
      [shop, true],
    ]);
    expect(detail.cases.map((c) => [c.title, c.status])).toEqual([
      [`Site merchant.localhost:${demo.port} loads`, "PASS"],
      [`Site shop1.store.localhost:${demo.port} loads`, "PASS"],
    ]);
    expect(detail.cases.some((c) => c.status === "SKIPPED")).toBe(false);
    expect(detail.steps.filter((s) => s.policyDecision === "deny")).toEqual([]);
  }, 120_000);

  it("a host the agent meets while browsing is asked about, and refused it is denied and BLOCKED, not SKIPPED", async () => {
    const reuse = await setup("local", true, "/storefront");
    const errors: string[] = [];
    const asked: string[] = [];
    const provider = scriptedProvider(
      (out) => [
        [{ id: "s", name: "test_create_suite", arguments: { title: "Links" } }],
        [
          {
            id: "c",
            name: "test_create_case",
            arguments: {
              suiteId: out("s")?.id,
              title: "Partner site",
              objective: "Open the partner page",
              expected: "Opens",
            },
          },
        ],
        [
          { id: "run", name: "test_update_case", arguments: { caseId: out("c")?.id, state: "running" } },
          {
            id: "open",
            name: "browser_open",
            arguments: { url: `http://partner.localhost:${demo.port}/help` },
          },
        ],
        [
          {
            id: "b",
            name: "test_record_result",
            arguments: {
              caseId: out("c")?.id,
              status: "BLOCKED",
              blocker: "partner.localhost was not allowed",
            },
          },
        ],
        [
          { id: "f", name: "test_finish", arguments: { summary: "Done" } },
          { id: "done", name: "control_complete", arguments: { summary: "Done" } },
        ],
      ],
      errors,
    );
    const { detail } = await scriptedRun(reuse, provider, "check the partner link", {
      approve: async () => "allow_once",
      userInput: async (r) => {
        asked.push(`${r.kind}: ${r.prompt}`);
        return { completed: false };
      },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^allow_host: .*partner\.localhost/);
    expect(errors.find((e) => /domain\.not_allowed/.test(e))).toMatch(
      /record the cases that need this host as BLOCKED/,
    );
    expect(detail.cases[0]!.status).toBe("BLOCKED");
    expect(detail.steps.find((s) => s.tool === "browser_open")!.policyDecision).toBe("deny");
  }, 120_000);
});

describe("a brief with ids and a dependency rule", () => {
  it("cites A3 on B9 (and nothing on B12), lists the report in brief order and saves the copy the brief asked for", async () => {
    const reuse = await setup("local", true, "/help");
    const workspace = join(dir, "ws");
    mkdirSync(workspace, { recursive: true });
    const brief = [
      "Save the report to qa/report.md.",
      "- [ ] **A3. Pay by card**",
      "- [ ] **B9. Refund an order**",
      "- [ ] **B12. Read the help page**",
      "If A3 is blocked, mark B9 BLOCKED.",
    ].join("\n");
    const provider = scriptedProvider((out) => {
      const id = (k: string) => out(k)?.id as string | undefined;
      return [
        [
          { id: "open", name: "browser_open", arguments: { url: reuse.env.baseUrl } },
          { id: "s", name: "test_create_suite", arguments: { title: "Brief" } },
        ],
        // Created out of brief order on purpose.
        [
          {
            id: "b12",
            name: "test_create_case",
            arguments: {
              suiteId: id("s"),
              title: "B12 Read the help page",
              objective: "Help",
              expected: "Help shown",
            },
          },
          {
            id: "a3",
            name: "test_create_case",
            arguments: { suiteId: id("s"), title: "A3 Pay by card", objective: "Pay", expected: "Paid" },
          },
          {
            id: "b9",
            name: "test_create_case",
            arguments: {
              suiteId: id("s"),
              title: "B9 Refund an order",
              objective: "Refund",
              expected: "Refunded",
            },
          },
        ],
        [
          { id: "dep", name: "test_add_dependency", arguments: { caseId: id("b9"), dependsOn: id("a3") } },
          {
            id: "a3b",
            name: "test_mark_blocked",
            arguments: { caseId: id("a3"), blocker: "No payment method is set up" },
          },
          {
            id: "b9b",
            name: "test_record_result",
            arguments: { caseId: id("b9"), status: "BLOCKED", blocker: "A3 is blocked", blockedBy: id("a3") },
          },
          { id: "run", name: "test_update_case", arguments: { caseId: id("b12"), state: "running" } },
          { id: "re", name: "browser_reload", arguments: {} },
          { id: "ev", name: "evidence_capture", arguments: { title: "Help" } },
          {
            id: "as",
            name: "test_record_assertion",
            arguments: {
              caseId: id("b12"),
              description: "Help heading",
              check: { type: "text_present", text: "Help" },
            },
          },
          { id: "p", name: "test_record_result", arguments: { caseId: id("b12"), status: "PASS" } },
        ],
        [
          { id: "f", name: "test_finish", arguments: { summary: "Done" } },
          {
            id: "done",
            name: "control_complete",
            arguments: { summary: "Done", title: "Payments and help" },
          },
        ],
      ];
    });
    const knowledge = new KnowledgeService(reuse.repos.knowledge, new Redactor());
    const r = await createRun({
      repos: reuse.repos,
      credentials: reuse.credentials,
      dataDir: dir,
      projectId: reuse.project.id,
      environmentId: reuse.env.id,
      providerConfigId: "scripted",
      providerLabel: "scripted",
      provider,
      system: SYSTEM_PROMPT,
      goal: "complete the qa in the attached brief",
      attachments: [{ kind: "text", name: "brief.md", mediaType: "text/markdown", text: brief }],
      workspace,
      host: await ChromiumTestHost.launch(),
      human: { approve: async () => "allow_once", userInput: async () => ({ completed: true }) },
      fixtures: (c) =>
        new FixtureManager(reuse.repos.fixtures, {
          projectId: reuse.project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k) => knowledge.retriever(reuse.project.id, k),
      downloads: { analyze: (p, f, m) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    });
    expect(await r.runtime.run()).toBe("COMPLETED");
    await r.dispose();
    const md = renderMarkdown(
      buildReportModel(await reportInput(reuse.repos, r.run.id, { appVersion: "test" })),
    );
    const rows = md.split("\n").filter((l) => /^\| (A3|B9|B12) \|/.test(l));
    expect(rows.map((l) => l.split(" | ")[0])).toEqual(["| A3", "| B9", "| B12"]);
    expect(rows[1]).toContain("Depends on A3 Pay by card, which was blocked");
    expect(rows[2]).not.toMatch(/A3/);
    const results = md.split("## Test results")[1]!;
    expect(results.indexOf("A3 Pay by card")).toBeLessThan(results.indexOf("B12 Read the help page"));
    // The copy the brief asked for is the Markdown report, in the workspace.
    const saved = readFileSync(join(workspace, "qa", "report.md"), "utf8");
    expect(saved).toContain("| ID | Check | Result | Notes |");
    expect(saved).toContain("A copy of this report was saved to");
  }, 120_000);
});

describe("project memory", () => {
  it("proposals stay out of the model's context until the user confirms them", async () => {
    const project = await setup("local");
    const seen: string[][] = [];
    const recording = (): import("@sqa/shared").ModelProvider => {
      const mock = new MockProvider();
      const contexts: string[] = [];
      seen.push(contexts);
      return {
        id: mock.id,
        getCapabilities: () => mock.getCapabilities(),
        testConnection: () => mock.testConnection(),
        continueResponse: (r) => mock.continueResponse(r),
        createResponse: (r) => {
          contexts.push(JSON.stringify(r.context.memories ?? []));
          return mock.createResponse(r);
        },
      };
    };
    const goal = "Test the complete login flow and give me a report.";
    const first = await runJourney(goal, "local", undefined, undefined, "/", project, recording());
    expect(first.state).toBe("COMPLETED");
    const proposed = await project.repos.memory.list(project.project.id);
    expect(proposed).toHaveLength(1);
    expect(proposed[0]).toMatchObject({ confirmed: false, originRunId: first.runId, type: "environment" });
    expect(seen[0]!.every((c) => c === "[]")).toBe(true);

    // The user confirms (and corrects) it; the next run sees the corrected text.
    await project.repos.memory.update(project.project.id, proposed[0]!.id, {
      confirmed: true,
      value: "Sign-in asks for a one-time code after the password; a person enters it.",
    });
    const second = await runJourney(goal, "local", undefined, undefined, "/", project, recording());
    expect(second.state).toBe("COMPLETED");
    expect(seen[1]![0]).toContain("a person enters it");
    // The second run proposes the same topic again, as a new unconfirmed proposal; the confirmed one is untouched.
    const after = await project.repos.memory.list(project.project.id);
    expect(after.filter((m) => m.confirmed)).toHaveLength(1);
    expect(after.find((m) => m.confirmed)?.value).toMatch(/a person enters it/);
    // The memory_propose step is bookkeeping; it doesn't break the regression export.
    const spec = readFileSync(join(dir, "reports", second.runId, "regression.spec.ts"), "utf8");
    expect(spec).not.toContain("memory_propose");
  }, 240_000);
});

describe("visual baselines across runs", () => {
  beforeAll(() => {
    journeyScreenshots = true;
  });
  afterAll(() => {
    journeyScreenshots = false;
  });
  it("reports a change against the stored baseline, and accepting the run's screenshot clears it", async () => {
    const project = await setup("production", true, "/help");
    const goal = "Check visual appearance of the help pages.";
    const first = await runJourney(goal, "production", undefined, undefined, "/help", project);
    const outcomes = (d: typeof first.detail) =>
      d.evidence
        .filter((e) => e.type === "visual_diff" && e.inline)
        .map(
          (e) =>
            e.inline as { path: string; outcome: string; baselineKey: string; screenshotEvidenceId: string },
        );
    expect(outcomes(first.detail).every((v) => v.outcome === "baseline_created")).toBe(true);

    demo.state.options.helpNotice = true;
    const second = await runJourney(goal, "production", undefined, undefined, "/help", project);
    const changed = outcomes(second.detail).find((v) => v.path === "/help")!;
    expect(changed.outcome).toBe("changed");
    expect(outcomes(second.detail).find((v) => v.path === "/help/contact")?.outcome).toBe("match");
    expect(second.detail.evidence.some((e) => e.type === "visual_diff" && e.mimeType === "image/png")).toBe(
      true,
    );

    // Accept: the stored screenshot (hash-checked) becomes the baseline, as the app's visual:accept does.
    const { VisualBaselines } = await import("@sqa/evidence-service");
    const baselines = new VisualBaselines(join(dir, "baselines", project.project.id));
    const shot = second.detail.evidence.find((e) => e.id === changed.screenshotEvidenceId)!;
    const png = readFileSync(join(dir, "evidence", second.runId, shot.storagePath!));
    baselines.accept(changed.baselineKey, png);
    expect(baselines.hash(changed.baselineKey)).toBe(shot.contentHash);

    const third = await runJourney(goal, "production", undefined, undefined, "/help", project);
    expect(outcomes(third.detail).every((v) => v.outcome === "match")).toBe(true);
  }, 300_000);
});

describe("chat: follow-ups, messages while running, codes sent in chat", () => {
  /** Shared createRun options for one project; `human` decides how the OTP request is answered. */
  async function chatBase(h: HumanInterface) {
    const ctx = await setup("local");
    const knowledge = new KnowledgeService(ctx.repos.knowledge, new Redactor());
    return {
      ctx,
      base: {
        repos: ctx.repos,
        credentials: ctx.credentials,
        dataDir: dir,
        projectId: ctx.project.id,
        environmentId: ctx.env.id,
        providerConfigId: "mock",
        providerLabel: "Deterministic mock (mock-sqa-1)",
        system: SYSTEM_PROMPT,
        human: h,
        fixtures: (c: { sandboxDir: string; environmentKind: string; destinationHost: () => string }) =>
          new FixtureManager(ctx.repos.fixtures, {
            projectId: ctx.project.id,
            libraryDir: join(dir, "fixtures"),
            sandboxDir: c.sandboxDir,
            environmentKind: c.environmentKind,
            destinationHost: c.destinationHost,
          }),
        knowledge: (k: string) => knowledge.retriever(ctx.project.id, k),
        downloads: { analyze: (p: string, f: string, m: string) => analyzeFile(p, f, m) },
        log: silentLogger,
        appVersion: "test",
      },
    };
  }

  it("a follow-up continues the ended chat with its history and earlier files, in a new tab", async () => {
    let sessionRef: import("@sqa/browser-runtime").BrowserSession | undefined;
    const { ctx, base } = await chatBase(human(() => sessionRef!, []));
    const first = await createRun({
      ...base,
      goal: "Smoke-test the main pages and report any console errors.",
      attachments: [
        {
          kind: "text",
          name: "spec.md",
          mediaType: "text/markdown",
          text: "# Spec\nThe home page lists orders.",
        },
      ],
      provider: new MockProvider(),
      host: await ChromiumTestHost.launch(),
    });
    sessionRef = first.session;
    expect(await first.runtime.run()).toBe("COMPLETED");
    await first.dispose();
    const runId = first.run.id;
    const casesBefore = (await ctx.repos.runs.detail(runId))!.cases.length;

    const updates: RunUpdate[] = [];
    const second = await createRun({
      ...base,
      goal: "ignored for a follow-up",
      resumeRunId: runId,
      followUp: { text: "Now do QA based on the md files I attached." },
      provider: new MockProvider(),
      host: await ChromiumTestHost.launch(),
      onUpdate: (_id, u) => updates.push(u),
    });
    sessionRef = second.session;
    expect(second.run.id).toBe(runId);
    const state = await second.runtime.run();
    const tabs = second.session.tabList();
    await second.dispose();

    expect(state).toBe("COMPLETED");
    const detail = (await ctx.repos.runs.detail(runId))!;
    // Same run, earlier plan kept, one new case for the follow-up that passed.
    expect(detail.cases.length).toBe(casesBefore + 1);
    const fu = detail.cases.find((c) => c.title.startsWith("Follow-up: Now do QA based on the md files"))!;
    expect(fu.status).toBe("PASS");
    // The model still had the file attached in the first message, and said which one it used.
    expect(fu.objective).toContain("spec.md");
    expect(detail.summary).toContain("spec.md");
    // The follow-up opened its page in a second tab.
    expect(detail.steps.some((s) => s.tool === "browser_new_tab" && s.ok)).toBe(true);
    expect(tabs.length).toBe(2);
    // Chat history: the original prompt, then the follow-up; the summary was said in the chat.
    const events = await ctx.repos.events.list(runId);
    expect(events.filter((e) => e.type === "run_started").length).toBe(1);
    expect(events.filter((e) => e.type === "run_continued").length).toBe(1);
    expect(
      updates.some((u) => u.type === "message" && u.role === "assistant" && /Follow-up 1/.test(u.text)),
    ).toBe(true);
    // Reports were rewritten and still reconcile.
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.totals.total).toBe(casesBefore + 1);
    expect(json.reconciliation.ok).toBe(true);
  }, 180_000);

  it("a one-time code sent in chat answers the OTP request, is filled by reference and never stored", async () => {
    let runtime: import("../src").AgentRuntime | undefined;
    let otp = "";
    const asked: string[] = [];
    // The user does not take over the browser: they paste the code into the chat instead.
    const h: HumanInterface = {
      approve: async () => "allow_once",
      userInput: (r) => {
        asked.push(r.kind);
        if (r.kind === "otp") {
          otp = demo.state.lastOtp.get("qa.user@example.test")!;
          setTimeout(() => void runtime!.sendUserMessage(`here is the code ${otp}`), 50);
        }
        return new Promise(() => undefined);
      },
    };
    const { ctx, base } = await chatBase(h);
    const r = await createRun({
      ...base,
      goal: "Test the complete login flow and give me a report.",
      provider: new MockProvider(),
      host: await ChromiumTestHost.launch(),
    });
    runtime = r.runtime;
    expect(await r.runtime.run()).toBe("COMPLETED");
    await r.dispose();
    expect(asked).toContain("otp");
    const detail = (await ctx.repos.runs.detail(r.run.id))!;
    expect(detail.cases.find((c) => c.title === "Sign-in with valid credentials succeeds")?.status).toBe(
      "PASS",
    );
    const fill = detail.steps.find(
      (s) =>
        s.tool === "browser_fill" &&
        (s.arguments as { secretRef?: string }).secretRef?.startsWith("chat_code_"),
    );
    expect(fill?.ok).toBe(true);
    // The code is nowhere: not in steps, events (including the transcript the model saw) or reports.
    expect(otp).toMatch(/^\d{6}$/);
    const all =
      JSON.stringify(detail) +
      JSON.stringify(await ctx.repos.events.list(r.run.id)) +
      readFileSync(join(dir, "reports", r.run.id, "report.json"), "utf8");
    expect(all).not.toContain(otp);
    expect(all).toContain("here is the code [REDACTED]");
  }, 180_000);

  it("a message sent while the agent works reaches the model at its next turn", async () => {
    let sessionRef: import("@sqa/browser-runtime").BrowserSession | undefined;
    const { ctx, base } = await chatBase(human(() => sessionRef!, []));
    const mock = new MockProvider();
    const seen: string[] = [];
    let runtime: import("../src").AgentRuntime | undefined;
    let turns = 0;
    const spy: import("@sqa/shared").ModelProvider = {
      id: "mock",
      getCapabilities: () => mock.getCapabilities(),
      testConnection: () => mock.testConnection(),
      cancel: async () => undefined,
      continueResponse: (q) => mock.continueResponse(q),
      createResponse: async (q) => {
        if (++turns === 2) await runtime!.sendUserMessage("Also check the footer links.");
        for (const m of q.messages) if (m.role === "user") seen.push(m.content);
        return mock.createResponse(q);
      },
    };
    const r = await createRun({
      ...base,
      goal: "Smoke-test the main pages and report any console errors.",
      provider: spy,
      host: await ChromiumTestHost.launch(),
    });
    sessionRef = r.session;
    runtime = r.runtime;
    expect(await r.runtime.run()).toBe("COMPLETED");
    await r.dispose();
    expect(
      seen.some((c) => c.includes("while you were working") && c.includes("Also check the footer links.")),
    ).toBe(true);
    const events = await ctx.repos.events.list(r.run.id);
    expect(events.some((e) => e.type === "user_message")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "assistant_message" &&
          /Noted your message: Also check the footer/.test(JSON.stringify(e.payload)),
      ),
    ).toBe(true);
  }, 180_000);
});

describe("limits wrap up instead of cutting the run off", () => {
  it("a run that hits its step limit finishes with a coverage summary, and a follow-up reopens what it missed", async () => {
    const { repos, credentials, project, env } = await setup("local");
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    const approvals: ApprovalRequest[] = [];
    let sessionRef: import("@sqa/browser-runtime").BrowserSession | undefined;
    const base = {
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "mock",
      providerLabel: "Deterministic mock (mock-sqa-1)",
      system: SYSTEM_PROMPT,
      human: human(() => sessionRef!, approvals),
      fixtures: (c: { sandboxDir: string; environmentKind: string; destinationHost: () => string }) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k: string) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p: string, f: string, m: string) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    };
    const updates: RunUpdate[] = [];
    const first = await createRun({
      ...base,
      goal: "Test the complete login flow and give me a report.",
      budgets: { maxSteps: 14, wrapUpTurns: 2, maxExtensions: 0 },
      provider: new MockProvider(),
      host: await ChromiumTestHost.launch(),
      onUpdate: (_id, u) => updates.push(u),
    });
    sessionRef = first.session;
    expect(await first.runtime.run()).toBe("COMPLETED");
    await first.dispose();
    const runId = first.run.id;
    const events = await repos.events.list(runId);
    expect(events.some((e) => e.type === "budget_exceeded")).toBe(true);
    // The model was told to wrap up, and the chat ends with what was covered and what was not.
    const last = updates.filter((u) => u.type === "message" && u.role === "assistant").at(-1);
    expect(last?.type === "message" && last.text).toMatch(/Coverage: \d+ cases? — .*not tested/);
    expect(last?.type === "message" && last.text).toMatch(/Send “continue”/);
    const missed = (await repos.runs.detail(runId))!.cases.filter((c) => c.status === "NOT_TESTED").length;
    expect(missed).toBeGreaterThan(0);

    const second = await createRun({
      ...base,
      goal: "ignored for a follow-up",
      resumeRunId: runId,
      followUp: { text: "continue" },
      provider: new MockProvider(),
      host: await ChromiumTestHost.launch(),
    });
    sessionRef = second.session;
    await second.runtime.run();
    await second.dispose();
    const reopened = (await repos.events.list(runId)).find((e) => e.type === "cases_reopened");
    expect(reopened).toBeDefined();
    expect((reopened!.payload as { count: number }).count).toBe(missed);
    const json = JSON.parse(readFileSync(join(dir, "reports", runId, "report.json"), "utf8"));
    expect(json.reconciliation.ok).toBe(true);
  }, 180_000);

  it("a run that keeps making progress continues past its step limit and tests every planned case", async () => {
    const { repos, credentials, project, env } = await setup("local");
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    let sessionRef: import("@sqa/browser-runtime").BrowserSession | undefined;
    const r = await createRun({
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "mock",
      providerLabel: "Deterministic mock (mock-sqa-1)",
      system: SYSTEM_PROMPT,
      human: human(() => sessionRef!, []),
      fixtures: (c: { sandboxDir: string; environmentKind: string; destinationHost: () => string }) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k: string) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p: string, f: string, m: string) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
      goal: "Test the complete login flow and give me a report.",
      budgets: { maxSteps: 14, wrapUpTurns: 2 },
      provider: new MockProvider(),
      host: await ChromiumTestHost.launch(),
    });
    sessionRef = r.session;
    expect(await r.runtime.run()).toBe("COMPLETED");
    await r.dispose();
    const events = await repos.events.list(r.run.id);
    expect(events.some((e) => e.type === "budget_extended")).toBe(true);
    expect(events.some((e) => e.type === "budget_exceeded")).toBe(false);
    // Every planned case ran: none was left NOT_TESTED because a limit was reached.
    const cases = (await repos.runs.detail(r.run.id))!.cases;
    expect(cases.length).toBeGreaterThan(1);
    expect(cases.every((c) => c.status && c.status !== "NOT_TESTED")).toBe(true);
  }, 180_000);
});

describe("general chat: answers, commands and web search, like a coding assistant", () => {
  async function chat(
    mode: string,
    workspace: string,
    h: HumanInterface = human(() => undefined as never, []),
  ) {
    const repos = createRepositories(storage.db);
    const credentials = new MemoryCredentialStore();
    const project = await repos.projects.create({ name: "Chat" });
    // A general chat: no target site, any site allowed (what the app creates when the message names no address).
    const env = await repos.projects.addEnvironment({
      projectId: project.id,
      name: "General chat",
      baseUrl: "about:blank",
      kind: "production",
      allowedDomains: ["*"],
      credentialRefs: {},
      qaRecordPrefixes: [],
      actionMode: mode,
    });
    const knowledge = new KnowledgeService(repos.knowledge, new Redactor());
    const base = {
      repos,
      credentials,
      dataDir: dir,
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "mock",
      providerLabel: "Deterministic mock (mock-sqa-1)",
      system: SYSTEM_PROMPT,
      workspace,
      human: h,
      fixtures: (c: { sandboxDir: string; environmentKind: string; destinationHost: () => string }) =>
        new FixtureManager(repos.fixtures, {
          projectId: project.id,
          libraryDir: join(dir, "fixtures"),
          sandboxDir: c.sandboxDir,
          environmentKind: c.environmentKind,
          destinationHost: c.destinationHost,
        }),
      knowledge: (k: string) => knowledge.retriever(project.id, k),
      downloads: { analyze: (p: string, f: string, m: string) => analyzeFile(p, f, m) },
      log: silentLogger,
      appVersion: "test",
    };
    return { repos, base };
  }

  it("runs a command in the workspace, searches the web, answers in text, and continues with a follow-up", async () => {
    demo = await startDemoTarget({ otp: false });
    const workspace = mkdtempSync(join(tmpdir(), "sqa-chat-ws-"));
    writeFileSync(join(workspace, "notes.txt"), "remember the milk\n");
    // The demo's results page stands in for the search engine, so the test never touches the real web.
    process.env.SQA_SEARCH_URL = `${demo.url}/search?q={q}`;
    try {
      const { repos, base } = await chat("autonomous", workspace);
      const updates: RunUpdate[] = [];
      const first = await createRun({
        ...base,
        goal: "What is in my notes? Run `cat notes.txt` and tell me.",
        provider: new MockProvider(),
        host: await ChromiumTestHost.launch(),
        onUpdate: (_id, u) => updates.push(u),
      });
      expect(await first.runtime.run()).toBe("COMPLETED");
      await first.dispose();
      const detail = (await repos.runs.detail(first.run.id))!;
      const cmd = detail.steps.find((s) => s.tool === "system_run_command")!;
      // Auto mode: the command ran without asking, in the workspace.
      expect(cmd.ok).toBe(true);
      expect(cmd.policyDecision).toBe("allow");
      expect(detail.cases).toHaveLength(0);
      // The answer is the chat's reply and the run's summary, with no test coverage note.
      const said = updates
        .filter((u) => u.type === "message" && u.role === "assistant")
        .map((u) => (u as { text: string }).text);
      expect(said.some((t) => t.includes("remember the milk"))).toBe(true);
      expect(detail.summary).toContain("remember the milk");
      expect(detail.summary).not.toContain("Coverage");

      // A follow-up in the same chat searches the web.
      const second = await createRun({
        ...base,
        goal: "ignored for a follow-up",
        resumeRunId: first.run.id,
        followUp: { text: "Now search the web for help pages." },
        provider: new MockProvider(),
        host: await ChromiumTestHost.launch(),
      });
      expect(await second.runtime.run()).toBe("COMPLETED");
      await second.dispose();
      const after = (await repos.runs.detail(first.run.id))!;
      const search = after.steps.find((s) => s.tool === "web_search")!;
      expect(search.ok).toBe(true);
      // Results came from the stand-in page, without its ad, and the answer links them.
      expect(after.summary).toContain(`[Help pages for help pages](${demo.url}/help)`);
      expect(after.summary).toContain(`(${demo.url}/login)`);
      expect(after.summary).not.toContain("Sponsored");
    } finally {
      delete process.env.SQA_SEARCH_URL;
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 120_000);

  it("read-only mode denies commands, and accept-changes asks before running one", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "sqa-chat-ws-"));
    try {
      const ro = await chat("read_only", workspace);
      const r1 = await createRun({
        ...ro.base,
        goal: "Make a file: run `touch made.txt`",
        provider: new MockProvider(),
        host: await ChromiumTestHost.launch(),
      });
      expect(await r1.runtime.run()).toBe("COMPLETED");
      await r1.dispose();
      const d1 = (await ro.repos.runs.detail(r1.run.id))!;
      expect(d1.steps.find((s) => s.tool === "system_run_command")!.policyDecision).toBe("deny");
      expect(existsSync(join(workspace, "made.txt"))).toBe(false);

      const approvals: ApprovalRequest[] = [];
      const full = await chat(
        "full",
        workspace,
        human(() => undefined as never, approvals),
      );
      const r2 = await createRun({
        ...full.base,
        goal: "Make a file: run `touch made.txt`",
        provider: new MockProvider(),
        host: await ChromiumTestHost.launch(),
      });
      expect(await r2.runtime.run()).toBe("COMPLETED");
      await r2.dispose();
      // The approval named the exact command, and the file exists only after it was allowed.
      expect(approvals.map((a) => a.requestedAction)).toEqual(["run: touch made.txt"]);
      expect(approvals[0]!.targetDomain).toBe("this computer");
      expect(existsSync(join(workspace, "made.txt"))).toBe(true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 120_000);
});
