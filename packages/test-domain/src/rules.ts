import type { CaseStatus, FailureClassification } from "@sqa/shared";

export interface ResolutionInput {
  status: CaseStatus;
  actual?: string;
  reason?: string;
  blocker?: string;
  failureClassification?: FailureClassification;
  /** Required for SKIPPED: whether the case was excluded by safety policy or by test scope. */
  skipBasis?: "policy" | "scope";
}

/** Facts the application has recorded itself. The model cannot supply these. */
export interface CaseFacts {
  expected: string;
  executedSteps: number;
  evidenceCount: number;
  assertions: { passed: boolean; method: "deterministic" | "ai" }[];
  dependencyStatuses: { caseId: string; status: CaseStatus | null }[];
}

export type RuleCheck = { ok: true } | { ok: false; violations: string[] };

/**
 * Status rules. The model proposes a status; this decides whether the recorded facts support it.
 */
export function checkResolution(input: ResolutionInput, facts: CaseFacts): RuleCheck {
  const v: string[] = [];
  const blank = (s?: string) => !s || s.trim().length === 0;
  const failedDeps = facts.dependencyStatuses.filter((d) => d.status !== "PASS");

  switch (input.status) {
    case "PASS": {
      if (facts.executedSteps === 0) v.push("PASS requires at least one executed step for this case");
      if (facts.evidenceCount === 0) v.push("PASS requires captured evidence");
      const deterministic = facts.assertions.filter((a) => a.method === "deterministic");
      if (deterministic.length === 0) v.push("PASS requires at least one deterministic assertion");
      if (facts.assertions.some((a) => !a.passed)) v.push("PASS is not allowed while an assertion failed");
      if (failedDeps.length > 0)
        v.push(
          `PASS requires passing dependencies; not passed: ${failedDeps.map((d) => d.caseId).join(", ")}`,
        );
      break;
    }
    case "FAIL":
      if (facts.executedSteps === 0) v.push("FAIL requires at least one executed step for this case");
      if (blank(facts.expected)) v.push("FAIL requires an expected result");
      if (blank(input.actual)) v.push("FAIL requires the actual result");
      if (!input.failureClassification) v.push("FAIL requires a failure classification");
      break;
    case "BLOCKED":
      if (blank(input.blocker)) v.push("BLOCKED requires a concrete blocker");
      break;
    case "NOT_TESTED":
      if (blank(input.reason)) v.push("NOT_TESTED requires a reason");
      break;
    case "SKIPPED":
      if (!input.skipBasis) v.push("SKIPPED requires a policy or scope basis");
      if (blank(input.reason)) v.push("SKIPPED requires an explicit reason");
      break;
  }
  return v.length === 0 ? { ok: true } : { ok: false, violations: v };
}
