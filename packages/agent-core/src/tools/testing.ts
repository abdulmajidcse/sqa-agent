import { CaseStatus, FailureClassification, newId, Priority, Severity } from "@sqa/shared";
import { PlanError } from "@sqa/test-domain";
import { type AnyTool, defineTool } from "@sqa/tool-registry";
import { z } from "zod";
import type { ToolContext } from "../context";

function base(name: string, description: string) {
  return {
    name,
    description,
    category: "test" as const,
    environments: "all" as const,
    enabledByDefault: true,
    risk: "none" as const,
    approval: "never" as const,
    mutating: false,
    audit: { category: "test", recordsArguments: true },
  };
}

const Id = z.string().min(3).max(64);

/** How long a text or element check waits for the page to get there; short-lived UI needs `message_appeared_since`. */
export const DEFAULT_WAIT_MS = 3_000;
export const MAX_WAIT_MS = 15_000;
const WaitMs = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_MS)
  .optional()
  .describe(
    `How long to wait for the check to hold, in ms (default ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}).`,
  );

/** Deterministic checks the application evaluates itself. */
export const AssertionCheck = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text_present"), text: z.string().min(1).max(300), waitMs: WaitMs }),
  z.object({ type: z.literal("text_absent"), text: z.string().min(1).max(300), waitMs: WaitMs }),
  z.object({
    type: z.literal("message_appeared_since"),
    text: z.string().min(1).max(300),
    since: z.enum(["case_start", "last_action"]).default("last_action"),
    waitMs: WaitMs,
  }),
  z.object({ type: z.literal("url_contains"), value: z.string().min(1).max(300) }),
  z.object({ type: z.literal("url_not_contains"), value: z.string().min(1).max(300) }),
  z.object({ type: z.literal("title_contains"), value: z.string().min(1).max(300) }),
  z.object({ type: z.literal("element_present"), elementId: z.string().regex(/^e\d+$/), waitMs: WaitMs }),
  z.object({ type: z.literal("element_absent"), elementId: z.string().regex(/^e\d+$/), waitMs: WaitMs }),
  z.object({
    type: z.literal("element_role_present"),
    role: z.string().max(40),
    name: z.string().max(200),
    waitMs: WaitMs,
  }),
  z.object({ type: z.literal("element_enabled"), elementId: z.string().regex(/^e\d+$/), waitMs: WaitMs }),
  z.object({
    type: z.literal("element_text_equals"),
    elementId: z.string().regex(/^e\d+$/),
    text: z.string().max(500),
    waitMs: WaitMs,
  }),
  z.object({
    type: z.literal("element_text_contains"),
    elementId: z.string().regex(/^e\d+$/),
    text: z.string().max(500),
    waitMs: WaitMs,
  }),
  z.object({
    type: z.literal("field_value_equals"),
    elementId: z.string().regex(/^e\d+$/),
    value: z.string().max(500),
  }),
  z.object({ type: z.literal("no_console_errors_since_case_start") }),
  z.object({ type: z.literal("no_failed_requests_since_case_start") }),
  z.object({ type: z.literal("download_min_size"), downloadId: z.string(), bytes: z.number().int().min(1) }),
  z.object({
    type: z.literal("number_equals"),
    label: z.string().max(200),
    actual: z.number(),
    expected: z.number(),
    tolerance: z.number().min(0).default(0),
  }),
]);
export type AssertionCheck = z.infer<typeof AssertionCheck>;

type Outcome = { passed: boolean; expected: string; actual: string };

/**
 * Evaluates a check. Text and element checks are polled until they hold or `waitMs` passes (default
 * `DEFAULT_WAIT_MS`), so a page still rendering is not reported as a failure; the final reading is what is recorded.
 */
export async function evaluate(check: AssertionCheck, ctx: ToolContext): Promise<Outcome> {
  const waitMs = "waitMs" in check ? (check.waitMs ?? DEFAULT_WAIT_MS) : 0;
  let r = await evaluateOnce(check, ctx);
  if (r.passed || waitMs <= 0) return r;
  const deadline = Date.now() + Math.min(waitMs, MAX_WAIT_MS);
  while (!r.passed && Date.now() < deadline && !ctx.signal.aborted) {
    await new Promise((res) => setTimeout(res, 150));
    r = await evaluateOnce(check, ctx).catch(() => r);
  }
  return r;
}

async function evaluateOnce(check: AssertionCheck, ctx: ToolContext): Promise<Outcome> {
  const tab = ctx.browser.active;
  const obs = () => ctx.browser.observe({ maxElements: 400 });
  switch (check.type) {
    case "text_present": {
      const ok = await tab.textPresent(check.text);
      return {
        passed: ok,
        expected: `page contains "${check.text}"`,
        actual: ok ? "found" : "not found on the page",
      };
    }
    case "text_absent": {
      const ok = !(await tab.textPresent(check.text));
      return {
        passed: ok,
        expected: `page does not contain "${check.text}"`,
        actual: ok ? "absent" : "present on the page",
      };
    }
    case "message_appeared_since": {
      // Every tab: a message may show on the page that opened a new one, or just before a navigation.
      const since =
        check.since === "case_start"
          ? (() => {
              const c = ctx.step.caseId ? ctx.plan.cases.get(ctx.step.caseId) : undefined;
              return c?.startedAt ? Date.parse(c.startedAt) : 0;
            })()
          : undefined;
      const tabs = ctx.browser.tabList().map((t) => ctx.browser.tab(t.id));
      const needle = check.text.replace(/\s+/g, " ").trim().toLowerCase();
      const hit = tabs
        .flatMap((t) =>
          since === undefined
            ? t.transientMessages.filter((m) => m.seq > t.lastActionSeq)
            : t.transientMessages.filter((m) => Date.parse(m.at) >= since),
        )
        .find((m) => m.text.toLowerCase().includes(needle));
      const recent = tabs
        .flatMap((t) => t.transientMessages)
        .slice(-5)
        .map((m) => `"${m.text}"`);
      return {
        passed: !!hit,
        expected: `a message containing "${check.text}" appeared since ${check.since === "case_start" ? "the case started" : "the last action"}`,
        actual: hit
          ? `appeared: "${ctx.redactor.text(hit.text)}"`
          : `no such message; recent messages: ${ctx.redactor.text(recent.join(", ")) || "none"}`,
      };
    }
    case "url_contains":
      return {
        passed: tab.url.includes(check.value),
        expected: `URL contains "${check.value}"`,
        actual: tab.url,
      };
    case "url_not_contains":
      return {
        passed: !tab.url.includes(check.value),
        expected: `URL does not contain "${check.value}"`,
        actual: tab.url,
      };
    case "title_contains": {
      const o = await obs();
      return {
        passed: o.title.includes(check.value),
        expected: `title contains "${check.value}"`,
        actual: o.title,
      };
    }
    case "element_present":
    case "element_absent": {
      const d = await tab.describe(check.elementId);
      const present = d !== null;
      return check.type === "element_present"
        ? {
            passed: present,
            expected: `element ${check.elementId} (${ctx.lastObservedName(check.elementId) ?? "?"}) is on the page`,
            actual: present ? "present" : "not on the page",
          }
        : {
            passed: !present,
            expected: `element ${check.elementId} is gone`,
            actual: present ? "still present" : "gone",
          };
    }
    case "element_role_present": {
      const o = await obs();
      const hit = o.elements.find(
        (e) => e.role === check.role && e.name.toLowerCase() === check.name.toLowerCase(),
      );
      return {
        passed: !!hit,
        expected: `a ${check.role} named "${check.name}"`,
        actual: hit
          ? `found ${hit.id}`
          : `none; ${check.role}s: ${
              o.elements
                .filter((e) => e.role === check.role)
                .map((e) => e.name)
                .slice(0, 10)
                .join(", ") || "none"
            }`,
      };
    }
    case "element_enabled": {
      const o = await obs();
      const el = o.elements.find((e) => e.id === check.elementId);
      return {
        passed: !!el?.enabled,
        expected: `element ${check.elementId} is enabled`,
        actual: el ? (el.enabled ? "enabled" : "disabled") : "not on the page",
      };
    }
    case "element_text_equals":
    case "element_text_contains": {
      const text = (await tab.elementText(check.elementId)) ?? "";
      const passed = check.type === "element_text_equals" ? text === check.text : text.includes(check.text);
      return {
        passed,
        expected: `${check.type === "element_text_equals" ? "text equals" : "text contains"} "${check.text}"`,
        actual: text || "(element missing or empty)",
      };
    }
    case "field_value_equals": {
      const st = await tab.fieldState(check.elementId);
      const actual = st?.value ?? "(missing)";
      return {
        passed: st?.value === check.value,
        expected: `value "${check.value}"`,
        actual: ctx.redactor.text(actual),
      };
    }
    case "no_console_errors_since_case_start":
    case "no_failed_requests_since_case_start": {
      const c = ctx.plan.getCase(ctx.step.caseId!);
      const since = c.startedAt ? Date.parse(c.startedAt) : 0;
      const list =
        check.type === "no_console_errors_since_case_start"
          ? [...tab.console.filter((x) => x.level === "error"), ...tab.pageErrors]
              .filter((x) => Date.parse(x.at) >= since)
              .map((x) => x.text)
          : tab
              .failedRequests()
              .filter((x) => Date.parse(x.at) >= since)
              .map((x) => `${x.method} ${x.url} ${x.status ?? x.error}`);
      return {
        passed: list.length === 0,
        expected: "none",
        actual: list.length ? ctx.redactor.text(list.slice(0, 5).join("; ")) : "none",
      };
    }
    case "download_min_size": {
      const d =
        ctx.browser.downloads.find((x) => x.id === check.downloadId) ??
        (await ctx.repos.runData
          .getDownload(check.downloadId)
          .then((r) => (r ? { totalBytes: r.sizeBytes } : undefined)));
      const size = d?.totalBytes ?? 0;
      return {
        passed: size >= check.bytes,
        expected: `download of at least ${check.bytes} bytes`,
        actual: d ? `${size} bytes` : "no such download",
      };
    }
    case "number_equals": {
      const passed = Math.abs(check.actual - check.expected) <= check.tolerance;
      return {
        passed,
        expected: `${check.label} = ${check.expected}${check.tolerance ? ` ± ${check.tolerance}` : ""}`,
        actual: String(check.actual),
      };
    }
  }
}

const planErr = <T>(fn: () => T) => {
  try {
    return fn();
  } catch (e) {
    if (e instanceof PlanError) throw new Error(e.message);
    throw e;
  }
};

/** A short report title, recorded for the report heading. */
export const ReportTitle = z
  .string()
  .min(3)
  .max(120)
  .describe(
    'Short title for the report naming what was tested, e.g. "Checkout and wholesale flows, shop.example.com". Not the user\'s request.',
  );

export const testingTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "test_create_suite",
      "Create a test suite (a group of related cases). Returns its id. Creating a suite with an existing title returns that suite.",
    ),
    input: z
      .object({ title: z.string().min(3).max(200), objective: z.string().max(1000).optional() })
      .strict(),
    output: z.object({ id: z.string(), title: z.string() }),
    handler: async ({ title, objective }: { title: string; objective?: string }, ctx) => {
      const existing = ctx.plan.suites.size;
      const s = ctx.plan.createSuite(ctx.redactor.text(title), ctx.redactor.text(objective ?? ""));
      if (ctx.plan.suites.size > existing) {
        await ctx.repos.runData.insertSuite({
          id: s.id,
          runId: ctx.runId,
          title: s.title,
          objective: s.objective,
          ordinal: s.ordinal,
        });
        await ctx.emit("suite_created", s);
      }
      return { id: s.id, title: s.title };
    },
  }),
  defineTool({
    ...base(
      "test_create_case",
      "Create a test case in a suite. Link the discoveries it covers with discoveryIds. Returns the case id.",
    ),
    input: z
      .object({
        suiteId: Id,
        title: z.string().min(3).max(200),
        objective: z.string().min(3).max(2000),
        expected: z.string().min(3).max(2000),
        priority: Priority.optional(),
        severity: Severity.optional(),
        preconditions: z.array(z.string().max(500)).max(20).optional(),
        testData: z.record(z.string(), z.string().max(500)).optional(),
        dependsOn: z.array(Id).max(20).optional(),
        requirementRefs: z.array(z.string().max(100)).max(20).optional(),
        discoveryIds: z.array(Id).max(20).optional(),
      })
      .strict(),
    output: z.object({ id: z.string(), title: z.string() }),
    handler: async (
      args: {
        suiteId: string;
        title: string;
        objective: string;
        expected: string;
        discoveryIds?: string[];
      } & Record<string, unknown>,
      ctx,
    ) => {
      const r = ctx.redactor;
      for (const ref of (args.requirementRefs as string[] | undefined) ?? [])
        if (!(await ctx.knowledge.section(ref)))
          throw new Error(`unknown requirement reference ${ref}; cite refs returned by knowledge_search`);
      const c = planErr(() =>
        ctx.plan.createCase({
          suiteId: args.suiteId,
          title: r.text(args.title),
          objective: r.text(args.objective),
          expected: r.text(args.expected),
          priority: args.priority as never,
          severity: args.severity as never,
          preconditions: (args.preconditions as string[] | undefined)?.map((p) => r.text(p)),
          testData: r.value(args.testData as Record<string, string> | undefined),
          dependsOn: args.dependsOn as string[] | undefined,
          requirementRefs: args.requirementRefs as string[] | undefined,
        }),
      );
      await ctx.repos.runData.insertCase({ ...c, runId: ctx.runId });
      for (const d of args.discoveryIds ?? []) {
        const disc = ctx.discoveries.get(d);
        if (!disc) continue;
        disc.coveredByCaseIds.push(c.id);
        await ctx.repos.runData.updateDiscovery(d, { coveredByCaseIds: disc.coveredByCaseIds });
      }
      await ctx.emit("case_created", {
        id: c.id,
        suiteId: c.suiteId,
        title: c.title,
        dependsOn: c.dependsOn,
      });
      return { id: c.id, title: c.title };
    },
  }),
  defineTool({
    ...base(
      "test_update_case",
      "Update a case's details, or set state 'running' to make it the current case so steps and evidence attach to it.",
    ),
    input: z
      .object({
        caseId: Id,
        state: z.enum(["running"]).optional(),
        title: z.string().min(3).max(200).optional(),
        objective: z.string().max(2000).optional(),
        expected: z.string().max(2000).optional(),
        priority: Priority.optional(),
        severity: Severity.optional(),
      })
      .strict(),
    output: z.object({ id: z.string(), current: z.boolean() }),
    handler: async (args: { caseId: string; state?: "running" } & Record<string, unknown>, ctx) => {
      const c = planErr(() => ctx.plan.getCase(args.caseId));
      if (c.status) throw new Error(`case ${c.id} already has result ${c.status}`);
      const { caseId: _, state, ...patch } = args;
      if (Object.keys(patch).length) ctx.plan.updateCase(c.id, ctx.redactor.value(patch) as never);
      if (state === "running") {
        ctx.plan.startCase(c.id);
        await ctx.emit("case_started", { caseId: c.id, title: c.title });
      }
      await ctx.persistCase(c.id);
      return { id: c.id, current: ctx.plan.currentCaseId === c.id };
    },
  }),
  defineTool({
    ...base(
      "test_add_step",
      "Record a manual note as a step of the current case (for actions performed by the user).",
    ),
    input: z.object({ caseId: Id, description: z.string().min(3).max(1000) }).strict(),
    output: z.object({ ok: z.literal(true) }),
    handler: async ({ caseId, description }: { caseId: string; description: string }, ctx) => {
      planErr(() => ctx.plan.getCase(caseId));
      await ctx.emit("case_note", { caseId, description: ctx.redactor.text(description) });
      return { ok: true as const };
    },
  }),
  defineTool({
    ...base(
      "test_record_assertion",
      "Evaluate a deterministic check now and record it on a case. The application performs the check; returns passed/expected/actual. check.type and its required fields (no other types exist): text_present {text}, text_absent {text}, url_contains {value}, url_not_contains {value}, title_contains {value}, element_present {elementId}, element_absent {elementId}, element_role_present {role, name}, element_enabled {elementId}, element_text_equals {elementId, text}, element_text_contains {elementId, text}, field_value_equals {elementId, value}, no_console_errors_since_case_start {}, no_failed_requests_since_case_start {}, download_min_size {downloadId, bytes}, number_equals {label, actual, expected, tolerance?}, message_appeared_since {text, since?: last_action | case_start}. Text and element checks take waitMs (default 3000, at most 15000) and poll until the check holds. For toasts, saved banners and other short-lived messages use message_appeared_since: the app records them as they appear, so it passes after they have gone or the page has moved on.",
    ),
    input: z.object({ caseId: Id, description: z.string().min(3).max(500), check: AssertionCheck }).strict(),
    output: z.object({ id: z.string(), passed: z.boolean(), expected: z.string(), actual: z.string() }),
    handler: async (
      { caseId, description, check }: { caseId: string; description: string; check: AssertionCheck },
      ctx,
    ) => {
      const c = planErr(() => ctx.plan.getCase(caseId));
      if (c.status) throw new Error(`case ${c.id} already has result ${c.status}`);
      const prevCase = ctx.step.caseId;
      ctx.step.caseId = caseId;
      // Element checks also keep the element's role and name, which outlive the page's element ids (used for export).
      const element =
        "elementId" in check
          ? await ctx.browser.active
              .describe(check.elementId)
              .then((d) => (d ? { role: d.role, name: d.name } : null))
              .catch(() => null)
          : null;
      const r = await evaluate(check, ctx);
      ctx.step.caseId = prevCase;
      const ev = await ctx.evidence.json(
        "assertion",
        `Assertion: ${description}`,
        { check, ...r, ...(element ? { element } : {}) },
        { caseId, stepId: ctx.step.id },
        "verification",
      );
      const id = newId("as");
      await ctx.repos.runData.insertAssertion({
        id,
        runId: ctx.runId,
        caseId,
        stepId: ctx.step.id,
        kind: check.type,
        method: "deterministic",
        description: ctx.redactor.text(description),
        expected: r.expected,
        actual: r.actual,
        passed: r.passed,
        evidenceIds: [ev.id],
      });
      await ctx.emit("assertion", { caseId, description, ...r });
      return { id, ...r };
    },
  }),
  defineTool({
    ...base(
      "test_record_observation",
      "Record an AI-assisted judgement (visual quality, requirement interpretation). It is stored as an opinion and never counts towards PASS.",
    ),
    input: z
      .object({
        caseId: Id,
        description: z.string().min(3).max(1000),
        assessment: z.enum(["looks_correct", "looks_wrong", "unclear"]),
      })
      .strict(),
    output: z.object({ id: z.string() }),
    handler: async (
      { caseId, description, assessment }: { caseId: string; description: string; assessment: string },
      ctx,
    ) => {
      planErr(() => ctx.plan.getCase(caseId));
      const id = newId("as");
      await ctx.repos.runData.insertAssertion({
        id,
        runId: ctx.runId,
        caseId,
        stepId: ctx.step.id,
        kind: "ai_judgement",
        method: "ai",
        description: ctx.redactor.text(description),
        expected: "AI-assisted assessment",
        actual: assessment,
        passed: assessment === "looks_correct",
        evidenceIds: [],
      });
      return { id };
    },
  }),
  defineTool({
    ...base(
      "test_record_result",
      "Record a case result. PASS needs executed steps, evidence and passing deterministic assertions; FAIL needs actual and failureClassification, and only for a product that misbehaved; BLOCKED needs blocker (blockedBy names the dependency that blocks it); INCONCLUSIVE needs toolIssue (the product may have worked but the tool could not confirm it); NOT_TESTED needs reason; SKIPPED needs reason and skipBasis. Unsupported results are rejected with the rule that failed.",
    ),
    input: z
      .object({
        caseId: Id,
        status: CaseStatus,
        actual: z.string().max(2000).optional(),
        reason: z.string().max(1000).optional(),
        blocker: z.string().max(1000).optional(),
        failureClassification: FailureClassification.optional(),
        skipBasis: z.enum(["policy", "scope"]).optional(),
        toolIssue: z
          .string()
          .max(1000)
          .optional()
          .describe("INCONCLUSIVE: what the tool could not confirm (the product is not blamed)."),
        blockedBy: Id.optional().describe(
          "BLOCKED: the case id (a dependency of this one) whose result blocks it, e.g. the brief's 'if A3 is blocked, mark B9 BLOCKED'.",
        ),
      })
      .strict(),
    output: z.object({ id: z.string(), status: CaseStatus }),
    handler: async (
      args: { caseId: string; status: z.infer<typeof CaseStatus> } & Record<string, unknown>,
      ctx,
    ) => {
      const c = planErr(() => ctx.plan.getCase(args.caseId));
      if (c.status) throw new Error(`case ${c.id} already has result ${c.status}`);
      const assertions = (await ctx.repos.runs.assertions(ctx.runId)).filter((a) => a.caseId === c.id);
      const evidenceCount =
        (await ctx.repos.runs.detail(ctx.runId))?.evidence.filter(
          (e) => e.caseId === c.id && e.type !== "assertion",
        ).length ?? 0;
      const r = ctx.redactor;
      const result = ctx.plan.resolve(
        c.id,
        {
          status: args.status,
          actual: args.actual ? r.text(args.actual as string) : undefined,
          reason: args.reason ? r.text(args.reason as string) : undefined,
          blocker: args.blocker ? r.text(args.blocker as string) : undefined,
          failureClassification: args.failureClassification as never,
          skipBasis: args.skipBasis as never,
          toolIssue: args.toolIssue ? r.text(args.toolIssue as string) : undefined,
          blockedBy: args.blockedBy as string | undefined,
        },
        {
          executedSteps: ctx.stepsForCase(c.id),
          evidenceCount,
          assertions: assertions.map((a) => ({
            passed: a.passed,
            method: a.method as "deterministic" | "ai",
          })),
        },
      );
      if (!result.ok) {
        await ctx.emit("result_rejected", {
          caseId: c.id,
          status: args.status,
          violations: result.violations,
        });
        throw new Error(`result rejected: ${result.violations.join("; ")}`);
      }
      await ctx.persistCase(c.id);
      await ctx.emit("case_result", {
        caseId: c.id,
        status: c.status,
        actual: c.actual,
        blocker: c.blocker,
        reason: c.statusReason,
      });
      if (c.status === "PASS" || c.status === "FAIL")
        for (const d of ctx.discoveries.values())
          if (d.coveredByCaseIds.includes(c.id) && d.verification === "ui_discovered") {
            d.verification = "technical_verified";
            await ctx.repos.runData.updateDiscovery(d.id, { verification: d.verification });
          }
      return { id: c.id, status: c.status! };
    },
  }),
  defineTool({
    ...base(
      "test_add_discovery",
      "Record a discovered capability (page, form, action, status set, step, integration). Every discovery appears in the coverage ledger.",
    ),
    input: z
      .object({
        kind: z.enum([
          "page",
          "navigation",
          "form",
          "action",
          "states",
          "transition",
          "step",
          "integration",
          "role",
          "other",
        ]),
        title: z.string().min(3).max(200),
        detail: z.string().max(2000).optional(),
        url: z.string().max(2000).optional(),
        confidence: z.enum(["high", "medium", "low"]).default("medium"),
      })
      .strict(),
    output: z.object({ id: z.string(), duplicateOf: z.string().optional() }),
    handler: async (
      args: { kind: string; title: string; detail?: string; url?: string; confidence: string },
      ctx,
    ) => {
      const title = ctx.redactor.text(args.title);
      const dup = [...ctx.discoveries.values()].find(
        (d) => d.kind === args.kind && d.title.toLowerCase() === title.toLowerCase(),
      );
      if (dup) return { id: dup.id, duplicateOf: dup.id };
      const id = newId("disc");
      const rec = {
        id,
        kind: args.kind,
        title,
        verification: "ui_discovered",
        coveredByCaseIds: [] as string[],
        detail: ctx.redactor.text(args.detail ?? ""),
        url: args.url ?? null,
      };
      ctx.discoveries.set(id, rec);
      await ctx.repos.runData.insertDiscovery({
        id,
        runId: ctx.runId,
        kind: args.kind,
        title,
        detail: rec.detail,
        url: rec.url,
        source: "observed_ui",
        confidence: args.confidence,
        verification: rec.verification,
        coveredByCaseIds: [],
      });
      const nodeKind =
        args.kind === "page" || args.kind === "step" ? "page" : args.kind === "states" ? "states" : null;
      if (nodeKind)
        await ctx.repos.runData.insertWorkflowNode({
          id: newId("wn"),
          runId: ctx.runId,
          key: id,
          label: title,
          kind: nodeKind,
          source: "observed_ui",
          confidence: args.confidence,
          verification: "ui_discovered",
        });
      await ctx.emit("discovery", { id, kind: args.kind, title });
      return { id };
    },
  }),
  defineTool({
    ...base(
      "test_add_transition",
      "Record a workflow transition between two discovered pages/states, as observed in the UI.",
    ),
    input: z
      .object({
        from: z.string().max(200),
        to: z.string().max(200),
        action: z.string().max(200),
        actor: z.string().max(100).optional(),
        verified: z.boolean().default(false),
      })
      .strict(),
    output: z.object({ id: z.string() }),
    handler: async (
      args: { from: string; to: string; action: string; actor?: string; verified: boolean },
      ctx,
    ) => {
      const id = newId("wt");
      await ctx.repos.runData.insertWorkflowTransition({
        id,
        runId: ctx.runId,
        fromKey: args.from,
        toKey: args.to,
        action: ctx.redactor.text(args.action),
        actor: args.actor ?? null,
        preconditions: [],
        source: "observed_ui",
        confidence: "medium",
        verification: args.verified ? "technical_verified" : "ui_discovered",
      });
      return { id };
    },
  }),
  defineTool({
    ...base(
      "test_add_dependency",
      "Make one case depend on another: run the dependency first. A dependent case still gets its own verdict from its own steps and assertions.",
    ),
    input: z.object({ caseId: Id, dependsOn: Id }).strict(),
    output: z.object({ id: z.string(), dependsOn: z.array(z.string()) }),
    handler: async ({ caseId, dependsOn }: { caseId: string; dependsOn: string }, ctx) => {
      const c = planErr(() => ctx.plan.addDependency(caseId, dependsOn));
      await ctx.persistCase(c.id);
      return { id: c.id, dependsOn: c.dependsOn };
    },
  }),
  defineTool({
    ...base("test_mark_blocked", "Shortcut for test_record_result with status BLOCKED."),
    input: z.object({ caseId: Id, blocker: z.string().min(3).max(1000) }).strict(),
    output: z.object({ id: z.string(), status: CaseStatus }),
    handler: async ({ caseId, blocker }: { caseId: string; blocker: string }, ctx) =>
      recordVia(ctx, { caseId, status: "BLOCKED", blocker }),
  }),
  defineTool({
    ...base("test_mark_not_tested", "Shortcut for test_record_result with status NOT_TESTED."),
    input: z.object({ caseId: Id, reason: z.string().min(3).max(1000) }).strict(),
    output: z.object({ id: z.string(), status: CaseStatus }),
    handler: async ({ caseId, reason }: { caseId: string; reason: string }, ctx) =>
      recordVia(ctx, { caseId, status: "NOT_TESTED", reason }),
  }),
  defineTool({
    ...base(
      "test_note_created_data",
      "Record test data this run created in the target (for cleanup and the report).",
    ),
    input: z.object({ description: z.string().min(3).max(500) }).strict(),
    output: z.object({ ok: z.literal(true) }),
    handler: async ({ description }: { description: string }, ctx) => {
      await ctx.emit("test_data_created", {
        description: ctx.redactor.text(description),
        caseId: ctx.step.caseId,
      });
      return { ok: true as const };
    },
  }),
  defineTool({
    ...base(
      "test_finish",
      "Declare that testing is finished. Unresolved cases will be closed as NOT_TESTED and listed in the report.",
    ),
    input: z.object({ summary: z.string().min(3).max(4000), title: ReportTitle.optional() }).strict(),
    output: z.object({ unresolved: z.array(z.object({ id: z.string(), title: z.string() })) }),
    handler: async ({ summary, title }: { summary: string; title?: string }, ctx) => {
      refuseUnfinished(ctx);
      await recordTitle(ctx, title);
      ctx.finishRequested = true;
      await ctx.emit("finish_requested", { summary: ctx.redactor.text(summary) });
      return { unresolved: ctx.plan.unresolved().map((c) => ({ id: c.id, title: c.title })) };
    },
  }),
];

/** Pushes back on finishing while planned cases or items listed in the brief are untested and the run could go on. */
export function refuseUnfinished(ctx: ToolContext) {
  const reason = ctx.finishPushback();
  if (reason) throw new Error(reason);
}

export async function recordTitle(ctx: ToolContext, title: string | undefined) {
  if (title) await ctx.emit("report_title", { title: ctx.redactor.text(title) });
}

async function recordVia(ctx: ToolContext, args: Record<string, unknown>) {
  const tool = testingTools.find((t) => t.name === "test_record_result")!;
  return tool.handler(tool.input.parse(args), ctx) as Promise<{
    id: string;
    status: z.infer<typeof CaseStatus>;
  }>;
}
