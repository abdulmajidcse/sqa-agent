import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChromiumTestHost, findChromium } from "@sqa/browser-runtime";
import { type RunningDemo, startDemoTarget } from "@sqa/demo-target";
import { analyzeFile } from "@sqa/file-analysis";
import { FixtureManager } from "@sqa/fixture-manager";
import { KnowledgeService } from "@sqa/knowledge-service";
import { createProvider, MockProvider, SYSTEM_PROMPT } from "@sqa/model-gateway";
import { buildReportModel, renderDocx, renderMarkdown } from "@sqa/report-engine";
import { Redactor, silentLogger } from "@sqa/shared";
import { createRepositories, MemoryCredentialStore, openStorage, type Storage } from "@sqa/storage";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

async function setup(kind: "local" | "production", otp = true, path = "/", actionMode?: string) {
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
    credentialRefs: { username: "demo.username", password: "demo.password" },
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

async function runJourney(
  goal: string,
  kind: "local" | "production",
  decide?: (r: ApprovalRequest) => "allow_once" | "reject",
  live?: Live,
  path = "/",
  reuse?: Awaited<ReturnType<typeof setup>>,
  provider?: import("@sqa/shared").ModelProvider,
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
    expect(md).toMatch(/^# Test the complete login flow/);
    for (const title of Object.keys(byTitle)) expect(md).toContain(title);
    expect(md).toContain("## 22. Policy exclusions and approvals");
    expect(md).toContain("**Allowed actions:** Automatic, non-production");
    expect(md).not.toContain("Correct-Horse-9");
    const docx = await renderDocx(model);
    expect(docx.subarray(0, 2).toString()).toBe("PK");
    const xml = strFromU8(unzipSync(new Uint8Array(docx))["word/document.xml"]!);
    expect(xml).toContain("Sign-in with valid credentials succeeds");
    expect(xml).toContain("Executive summary");
    expect(xml).not.toContain("Correct-Horse-9");
    // Screenshot evidence exists on disk with hashes.
    const shots = detail.evidence.filter((e) => e.type === "screenshot");
    expect(shots.length).toBeGreaterThanOrEqual(4);
    expect(existsSync(join(dir, "evidence", runId, shots[0]!.storagePath!))).toBe(true);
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
        type: liveBaseUrl ? "anthropic_compatible" : "anthropic",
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

describe("quality checks journey", () => {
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
