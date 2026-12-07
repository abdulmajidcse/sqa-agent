import { describe, expect, it } from "vitest";
import { coverageLedger, reconcile, TestPlan } from "../src";

const executed = {
  executedSteps: 2,
  evidenceCount: 1,
  assertions: [{ passed: true, method: "deterministic" as const }],
};

function setup() {
  const plan = new TestPlan();
  const suite = plan.createSuite("Login");
  const a = plan.createCase({
    suiteId: suite.id,
    title: "Valid login",
    objective: "o",
    expected: "dashboard shown",
  });
  const b = plan.createCase({
    suiteId: suite.id,
    title: "Logout",
    objective: "o",
    expected: "login shown",
    dependsOn: [a.id],
  });
  return { plan, suite, a, b };
}

describe("status rules", () => {
  it("rejects PASS without evidence", () => {
    const { plan, a } = setup();
    const r = plan.resolve(a.id, { status: "PASS" }, { ...executed, evidenceCount: 0 });
    expect(r.ok).toBe(false);
    expect(plan.getCase(a.id).status).toBeNull();
  });
  it("rejects PASS without execution", () => {
    const { plan, a } = setup();
    expect(plan.resolve(a.id, { status: "PASS" }, { ...executed, executedSteps: 0 }).ok).toBe(false);
  });
  it("rejects PASS with only AI assertions", () => {
    const { plan, a } = setup();
    expect(
      plan.resolve(a.id, { status: "PASS" }, { ...executed, assertions: [{ passed: true, method: "ai" }] })
        .ok,
    ).toBe(false);
  });
  it("rejects PASS when an assertion failed", () => {
    const { plan, a } = setup();
    const r = plan.resolve(
      a.id,
      { status: "PASS" },
      {
        ...executed,
        assertions: [
          { passed: true, method: "deterministic" },
          { passed: false, method: "deterministic" },
        ],
      },
    );
    expect(r.ok).toBe(false);
  });
  it("accepts PASS with execution, evidence and passing assertions", () => {
    const { plan, a } = setup();
    expect(plan.resolve(a.id, { status: "PASS" }, executed).ok).toBe(true);
    expect(plan.getCase(a.id).status).toBe("PASS");
  });
  it("requires actual and classification for FAIL", () => {
    const { plan, a } = setup();
    expect(plan.resolve(a.id, { status: "FAIL" }, executed).ok).toBe(false);
    expect(
      plan.resolve(
        a.id,
        { status: "FAIL", actual: "500 page", failureClassification: "PRODUCT_DEFECT" },
        executed,
      ).ok,
    ).toBe(true);
  });
  it("requires a blocker for BLOCKED and a basis for SKIPPED", () => {
    const { plan, a, b } = setup();
    expect(plan.resolve(a.id, { status: "BLOCKED" }, executed).ok).toBe(false);
    expect(plan.resolve(a.id, { status: "BLOCKED", blocker: "OTP never arrived" }, executed).ok).toBe(true);
    expect(plan.resolve(b.id, { status: "SKIPPED", reason: "x" }, executed).ok).toBe(false);
    expect(
      plan.resolve(
        b.id,
        { status: "SKIPPED", reason: "delete denied in production", skipBasis: "policy" },
        executed,
      ).ok,
    ).toBe(true);
  });
  it("lets a case PASS on its own evidence when a dependency failed, and notes the dependency", () => {
    const { plan, a, b } = setup();
    plan.resolve(a.id, { status: "FAIL", actual: "x", failureClassification: "UNKNOWN" }, executed);
    expect(plan.resolve(b.id, { status: "PASS" }, executed).ok).toBe(true);
    expect(plan.getCase(b.id).statusReason).toBe(`verified on its own; dependency ${a.id} was FAIL`);
  });
  it("still rejects PASS without the case's own steps, evidence and assertions", () => {
    const { plan, a, b } = setup();
    plan.resolve(a.id, { status: "FAIL", actual: "x", failureClassification: "UNKNOWN" }, executed);
    expect(plan.resolve(b.id, { status: "PASS" }, { ...executed, assertions: [] }).ok).toBe(false);
  });
});

describe("closing a run", () => {
  it("marks unrun dependents NOT_TESTED with the dependency as reason, never PASS", () => {
    const { plan, a, b } = setup();
    plan.resolve(a.id, { status: "BLOCKED", blocker: "env down" }, executed);
    const closed = plan.closeUnresolved("run ended");
    expect(closed.map((c) => c.id)).toEqual([b.id]);
    expect(plan.getCase(b.id).status).toBe("NOT_TESTED");
    expect(plan.getCase(b.id).statusReason).toContain(a.id);
    expect(plan.unresolved()).toHaveLength(0);
  });
  it("reopens cases a stopped run never reached, keeping verdicts", () => {
    const { plan, a, b } = setup();
    plan.resolve(a.id, { status: "PASS" }, executed);
    plan.closeUnresolved("not run: step limit of 5 reached");
    expect(plan.getCase(b.id).status).toBe("NOT_TESTED");
    expect(plan.reopenNeverRan().map((c) => c.id)).toEqual([b.id]);
    expect(plan.getCase(b.id).status).toBeNull();
    expect(plan.getCase(a.id).status).toBe("PASS");
  });
  it("detects dependency cycles", () => {
    const { plan, a, b } = setup();
    expect(() => plan.addDependency(a.id, b.id)).toThrow(/cycle/);
  });
});

describe("reconciliation", () => {
  it("passes when totals match case-level results", () => {
    const { plan, a } = setup();
    plan.resolve(a.id, { status: "PASS" }, executed);
    plan.closeUnresolved("x");
    const r = reconcile([...plan.cases.values()], { PASS: 1, NOT_TESTED: 1, total: 2 });
    expect(r.ok).toBe(true);
  });
  it("flags mismatched claims and unresolved cases", () => {
    const { plan } = setup();
    const r = reconcile([...plan.cases.values()], { PASS: 2 });
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toMatch(/no result/);
    expect(r.problems.join(" ")).toMatch(/claimed PASS=2/);
  });
});

describe("coverage ledger", () => {
  it("lists every discovery including untested ones", () => {
    const { plan, a, b } = setup();
    plan.resolve(a.id, { status: "PASS" }, executed);
    const ledger = coverageLedger(
      [
        {
          id: "d1",
          kind: "form",
          title: "Login form",
          verification: "technical_verified",
          coveredByCaseIds: [a.id],
        },
        {
          id: "d2",
          kind: "action",
          title: "Logout",
          verification: "ui_discovered",
          coveredByCaseIds: [b.id],
        },
        {
          id: "d3",
          kind: "action",
          title: "Delete account",
          verification: "not_executed_policy",
          coveredByCaseIds: [],
        },
        { id: "d4", kind: "page", title: "Settings", verification: "ui_discovered", coveredByCaseIds: [] },
      ],
      plan.cases,
    );
    expect(ledger.rows.map((r) => r.state)).toEqual([
      "tested",
      "planned_not_run",
      "excluded_by_policy",
      "untested",
    ]);
    expect(ledger.summary.discovered).toBe(4);
  });
});

describe("results the tool, not the product, caused", () => {
  const facts = (passed: boolean) => ({
    executedSteps: 2,
    evidenceCount: 1,
    assertions: [{ passed, method: "deterministic" as const }],
  });

  it.each([
    "The toast had already disappeared when checked; the product works.",
    "Product worked as expected but the run tool rejects a PASS.",
    "Saved banner vanished before the check (timing issue)",
  ])("rejects a FAIL whose actual says the product worked or blames the tool: %s", (actual) => {
    const plan = new TestPlan();
    const c = plan.createCase({
      suiteId: plan.createSuite("S").id,
      title: "Save",
      objective: "o",
      expected: "x",
    });
    const r = plan.resolve(
      c.id,
      { status: "FAIL", actual, failureClassification: "PRODUCT_DEFECT" },
      facts(false),
    );
    expect(r.ok).toBe(false);
    expect(!r.ok && r.violations.join(" ")).toMatch(/INCONCLUSIVE/);
    expect(c.status).toBeNull();
  });

  it("still accepts a real product FAIL", () => {
    const plan = new TestPlan();
    const c = plan.createCase({
      suiteId: plan.createSuite("S").id,
      title: "Save",
      objective: "o",
      expected: "x",
    });
    const r = plan.resolve(
      c.id,
      { status: "FAIL", actual: "Saving returns a 500 error page", failureClassification: "PRODUCT_DEFECT" },
      facts(false),
    );
    expect(r.ok).toBe(true);
  });

  it("a harness-only miss gives INCONCLUSIVE, which needs a toolIssue and is counted on its own", () => {
    const plan = new TestPlan();
    const c = plan.createCase({
      suiteId: plan.createSuite("S").id,
      title: "Save",
      objective: "o",
      expected: "x",
    });
    expect(plan.resolve(c.id, { status: "INCONCLUSIVE" }, facts(false)).ok).toBe(false);
    const r = plan.resolve(
      c.id,
      { status: "INCONCLUSIVE", toolIssue: "the toast was gone before the check" },
      facts(false),
    );
    expect(r.ok).toBe(true);
    expect(c.statusReason).toBe("tool issue: the toast was gone before the check");
    const t = reconcile([...plan.cases.values()]);
    expect(t.ok).toBe(true);
    expect(t.totals.INCONCLUSIVE).toBe(1);
    expect(t.totals.FAIL).toBe(0);
  });
});

describe("a dependency rule in the brief", () => {
  it("BLOCKED blockedBy must be a dependency, and the reason names it", () => {
    const plan = new TestPlan();
    const s = plan.createSuite("S");
    const a3 = plan.createCase({ suiteId: s.id, title: "A3 Pay", objective: "o", expected: "x" });
    const b9 = plan.createCase({ suiteId: s.id, title: "B9 Refund", objective: "o", expected: "x" });
    plan.resolve(a3.id, { status: "BLOCKED", blocker: "payment sandbox down" }, executed);
    expect(plan.resolve(b9.id, { status: "BLOCKED", blocker: "A3", blockedBy: a3.id }, executed).ok).toBe(
      false,
    );
    plan.addDependency(b9.id, a3.id);
    expect(
      plan.resolve(b9.id, { status: "BLOCKED", blocker: "A3 is blocked", blockedBy: a3.id }, executed).ok,
    ).toBe(true);
    expect(b9.statusReason).toBe(`blocked by A3 Pay (${a3.id}), which was BLOCKED`);
  });
});
