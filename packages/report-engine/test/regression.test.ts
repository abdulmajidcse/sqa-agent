import type { AssertionRow, EvidenceRow, TestCaseRow, TestStepRow } from "@sqa/storage";
import { describe, expect, it } from "vitest";
import { exportRegression } from "../src";

const kase = (id: string, status: string | null, dependsOn: string[] = []) =>
  ({ id, title: `Case ${id}`, status, dependsOn }) as unknown as TestCaseRow;
const step = (id: string, caseId: string, seq: number, tool: string, args: Record<string, unknown>) =>
  ({ id, caseId, seq, tool, arguments: args, ok: true }) as unknown as TestStepRow;
const check = (caseId: string, stepId: string, evId: string) =>
  ({
    caseId,
    stepId,
    method: "deterministic",
    passed: true,
    description: "d",
    evidenceIds: [evId],
  }) as unknown as AssertionRow;
const ev = (id: string, inline: unknown) => ({ id, inline }) as unknown as EvidenceRow;

describe("regression export", () => {
  it("uses role locators and env secrets, and replays dependencies first", () => {
    const out = exportRegression({
      runId: "run_1",
      baseUrl: "http://app.test/",
      cases: [kase("a", "PASS"), kase("b", "PASS", ["a"])],
      steps: [
        step("s1", "a", 1, "browser_open", { url: "http://app.test/login" }),
        step("s2", "a", 2, "browser_fill", {
          secretRef: "password",
          targetRole: "textbox",
          targetName: "Password",
        }),
        step("s3", "a", 3, "browser_click", {
          elementId: "e9",
          targetRole: "button",
          targetName: 'Sign "in"',
        }),
        step("s4", "b", 4, "browser_click", {
          elementId: "e3",
          targetRole: "button",
          targetName: "Sign out",
        }),
      ],
      assertions: [check("a", "s3", "v1"), check("b", "s4", "v2")],
      evidence: [
        ev("v1", { check: { type: "url_contains", value: "/dashboard" } }),
        ev("v2", {
          check: { type: "element_present", elementId: "e1" },
          element: { role: "textbox", name: "Email" },
        }),
      ],
    });
    expect(out.exported.map((e) => e.caseId)).toEqual(["a", "b"]);
    expect(out.env).toEqual(["SQA_SECRET_PASSWORD"]);
    expect(out.source).toContain('await page.goto("/login");');
    expect(out.source).toContain('.fill(secret("SQA_SECRET_PASSWORD"))');
    // Names are JSON-escaped, never spliced raw into code.
    expect(out.source).toContain('{ name: "Sign \\"in\\"", exact: true }');
    expect(out.source).not.toMatch(/"e\d+"/);
    // Case b replays a's steps first, then its own.
    const b = out.source.slice(out.source.indexOf('test("Case b"'));
    expect(b.indexOf("Password")).toBeLessThan(b.indexOf("Sign out"));
    expect(b).toContain(
      'await expect(page.getByRole("textbox", { name: "Email", exact: true })).toBeVisible();',
    );
  });

  it("skips what it can't replay, saying why, including dependents", () => {
    const out = exportRegression({
      runId: "run_2",
      baseUrl: "http://app.test/",
      cases: [kase("a", "PASS"), kase("b", "PASS", ["a"]), kase("c", "FAIL"), kase("d", "PASS", ["c"])],
      steps: [
        step("s1", "a", 1, "control_request_user_input", { kind: "otp" }),
        step("s2", "b", 2, "browser_click", { elementId: "e1" }),
      ],
      assertions: [check("a", "s1", "v1"), check("b", "s2", "v1")],
      evidence: [ev("v1", { check: { type: "url_contains", value: "/x" } })],
    });
    expect(out.exported).toEqual([]);
    expect(Object.fromEntries(out.skipped.map((s) => [s.caseId, s.reason]))).toEqual({
      a: "step #1 needed a person (otp), e.g. a one-time code",
      b: 'depends on "Case a", which can\'t be exported (step #1 needed a person (otp), e.g. a one-time code)',
      d: 'depends on "Case c", which did not pass',
    });
    expect(out.source).not.toContain("test(");
  });
});
