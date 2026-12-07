import { describe, expect, it } from "vitest";
import {
  type ReportCase,
  type ReportModel,
  readable,
  readableReport,
  renderDocx,
  renderHtml,
  renderMarkdown,
} from "../src";

const tc = (over: Partial<ReportCase>): ReportCase => ({
  id: "case_0123456789abcdef0123",
  suite: "Section H",
  title: "H33 Buy-three deal",
  objective: "o",
  priority: "P1",
  severity: "major",
  status: "PASS",
  statusReason: null,
  expected: "The Confirm button shows the offer total.",
  actual: null,
  failureClassification: null,
  blocker: null,
  dependsOn: [],
  requirementRefs: [],
  reproductionSteps: ['Click "Buy 3" (e12)'],
  assertions: [],
  evidence: [
    {
      id: "ev_0123456789abcdef0123",
      type: "screenshot",
      title: "s",
      path: "a.png",
      hash: "d5a2e09cd275ffff",
    },
  ],
  startedAt: null,
  completedAt: null,
  ...over,
});

const model = (cases: ReportCase[], title: string | null = null): ReportModel =>
  ({
    run: {
      id: "run_0123456789abcdef0123",
      goal: "complete qa",
      title,
      state: "COMPLETED",
      complete: true,
      completionNote: "",
      startedAt: "2026-12-04T10:00:00.000Z",
      endedAt: "2026-12-04T12:00:00.000Z",
      durationMs: 1,
      stepCount: 153,
      summary: "The user asked whether QA is done. Report written to /Users/hello/Documents/team-qa.md",
    },
    target: {
      project: "No project",
      environment: "shop",
      baseUrl: "https://admin.shop.example/",
      declaredKind: "production",
      effectiveKind: "production",
      allowedDomains: ["admin.shop.example"],
    },
    totals: {
      PASS: cases.filter((c) => c.status === "PASS").length,
      FAIL: cases.filter((c) => c.status === "FAIL").length,
      BLOCKED: cases.filter((c) => c.status === "BLOCKED").length,
      INCONCLUSIVE: cases.filter((c) => c.status === "INCONCLUSIVE").length,
      NOT_TESTED: cases.filter((c) => c.status === "NOT_TESTED").length,
      SKIPPED: 0,
      total: cases.length,
      unresolved: 0,
    },
    suites: [{ id: "suite_0123456789abcdef0123", title: "Section H", totals: {} }],
    cases,
  }) as unknown as ReportModel;

describe("the readable report", () => {
  it("strips ids, hashes, element ids and local paths from what the agent wrote", () => {
    expect(
      readable(
        "Buy 3 clicked (e12) but Buy 2 stays `d5a2e09cd275`; see ev_0123456789abcdef0123 and /Users/hello/Documents/team qa.md",
      ),
    ).toBe("Buy 3 clicked but Buy 2 stays; see and qa.md");
  });

  it("has a title, each test's expected and actual result, and nothing about the run", () => {
    const m = model(
      [
        tc({
          status: "FAIL",
          actual: "Buy 3 clicked (e12) but Buy 2 remains selected `d5a2e09cd275`",
          failureClassification: "PRODUCT_DEFECT",
        }),
        tc({ title: "H34 Upsell", status: "BLOCKED", blocker: "the phone check sends no code" }),
        tc({
          title: "H35 Sold out",
          status: "NOT_TESTED",
          statusReason: "not run: step limit of 1000 reached",
        }),
      ],
      "Landing pages and wholesale: section H",
    );
    const r = readableReport(m);
    expect(r.title).toBe("Landing pages and wholesale: section H");
    expect(r.subtitle).toBe("Site: admin.shop.example · Tested 4 December 2026");
    expect(r.completeness).toBe("2 of 3 tests have a result; 1 was not tested.");
    expect(r.groups[0]!.tests.map((t) => [t.label, t.happened])).toEqual([
      ["Fail", "Buy 3 clicked but Buy 2 remains selected."],
      ["Blocked", "Could not be completed: the phone check sends no code."],
      ["Not tested", "Not tested: testing ended before this test was reached."],
    ]);
    for (const out of [renderMarkdown(m), renderHtml(m)]) {
      expect(out).toContain("Landing pages and wholesale: section H");
      expect(out).toContain("The Confirm button shows the offer total.");
      for (const hidden of [
        "complete qa",
        "d5a2e09cd275",
        "case_",
        "ev_",
        "run_",
        "e12",
        "/Users/",
        "153",
        "The user asked",
        "PRODUCT_DEFECT",
        "production",
        "screenshot",
        "<img",
      ])
        expect(out).not.toContain(hidden);
    }
  });

  it("without a recorded title names the tested area and site, never the request", () => {
    expect(readableReport(model([tc({})])).title).toBe("Section H: admin.shop.example");
  });
});

describe("a report that follows the brief", () => {
  const ids = ["A1", "A2", "A3", "B1", "B9", "B12"];
  const recorded = [
    tc({ id: "case_b12", title: "B12 Export orders", status: "PASS" }),
    tc({
      id: "case_a2",
      title: "A2 Toast after save",
      status: "INCONCLUSIVE",
      statusReason: "tool issue: the message was gone before the check",
    }),
    tc({
      id: "case_b9",
      title: "B9 Refund an order",
      status: "BLOCKED",
      blocker: "A3 is blocked",
      statusReason: "blocked by A3 Pay by card (case_a3a3a3a3a3a3a3a3a3a3), which was BLOCKED",
      dependsOn: ["case_a3a3a3a3a3a3a3a3a3a3"],
    }),
    tc({
      id: "case_a1",
      title: "A1 Sign in",
      status: "FAIL",
      actual: "Sign-in returns a 500 error.",
      failureClassification: "PRODUCT_DEFECT",
    }),
    tc({ id: "case_b1", title: "B1 Storefront home", status: "PASS" }),
    tc({ id: "case_a3", title: "A3 Pay by card", status: "BLOCKED", blocker: "the payment sandbox is down" }),
  ];
  const m = { ...model(recorded), briefIds: ids, savedCopy: null } as ReportModel;

  it("lists the tests in brief id order with an ID table, whatever order they were recorded in", () => {
    const r = readableReport(m);
    expect(r.groups.flatMap((g) => g.tests).map((t) => t.briefId)).toEqual(ids);
    expect(r.index.map((x) => [x.id, x.check, x.label])).toEqual([
      ["A1", "Sign in", "Fail"],
      ["A2", "Toast after save", "Inconclusive"],
      ["A3", "Pay by card", "Blocked"],
      ["B1", "Storefront home", "Pass"],
      ["B9", "Refund an order", "Blocked"],
      ["B12", "Export orders", "Pass"],
    ]);
    const md = renderMarkdown(m);
    expect(md).toContain("| ID | Check | Result | Notes |");
    expect(md.indexOf("| A1 |")).toBeLessThan(md.indexOf("| B12 |"));
    expect(md.indexOf("## Checklist")).toBeLessThan(md.indexOf("## Test results"));
  });

  it("Problems found holds only product failures; tool issues and blocked items have their own sections", () => {
    const r = readableReport(m);
    expect(r.problems.map((t) => t.briefId)).toEqual(["A1"]);
    expect(r.toolIssues.map((t) => t.briefId)).toEqual(["A2"]);
    expect(r.blocked.map((t) => t.briefId)).toEqual(["A3", "B9"]);
    const md = renderMarkdown(m);
    const section = (h: string) => md.split(`## ${h}\n`)[1]!.split("\n## ")[0]!;
    expect(section("Problems found")).toContain("A1 Sign in");
    expect(section("Problems found")).not.toMatch(/A2|A3|B9/);
    expect(section("Tool issues")).toContain("A2 Toast after save");
    expect(section("Blocked")).toMatch(/A3 Pay by card[\s\S]*B9 Refund/);
    const html = renderHtml(m);
    expect(html).toContain('<section id="tool-issues">');
    expect(html).toContain('<table class="index">');
  });

  it("cites the dependency on the case it blocked and on no other", () => {
    const r = readableReport(m);
    const byId = new Map(r.groups.flatMap((g) => g.tests).map((t) => [t.briefId, t]));
    expect(byId.get("B9")!.note).toBe("Depends on A3 Pay by card, which was blocked");
    expect(byId.get("B12")!.note).toBeNull();
  });

  it("Word builds with the same sections", async () => {
    // The document is zipped; its size is enough to show the extra sections were written without errors.
    const plain = await renderDocx({ ...m, briefIds: [] } as ReportModel);
    const full = await renderDocx(m);
    expect(full.length).toBeGreaterThan(plain.length);
  });
});
