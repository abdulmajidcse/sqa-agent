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
