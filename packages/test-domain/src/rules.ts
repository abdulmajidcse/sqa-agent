import type { CaseStatus, FailureClassification } from "@sqa/shared";

export interface ResolutionInput {
  status: CaseStatus;
  actual?: string;
  reason?: string;
  blocker?: string;
  failureClassification?: FailureClassification;
  /** Required for SKIPPED: whether the case was excluded by safety policy or by test scope. */
  skipBasis?: "policy" | "scope";
  /** Required for INCONCLUSIVE: what the tool could not do (the product's behaviour is not in question). */
  toolIssue?: string;
  /** For BLOCKED: the case (one of its dependencies) whose result blocks this one. */
  blockedBy?: string;
}

/**
 * A FAIL whose own account says the product worked, or that blames timing or the tool rather than the product. Such
 * a result is a harness problem, not a defect: the agent should check again or record INCONCLUSIVE.
 */
const PRODUCT_WORKED =
  /\b(product|feature|app(lication)?|page|it|flow|form|everything)\s+(actually\s+|did\s+)?(works?|worked|behaved (as expected|correctly)|functions? (correctly|as expected))\b|\bworks? as expected\b|\bworked (correctly|fine|as expected)\b|\bbehaved as expected\b|\b(not|no) a (product )?(bug|defect)\b/i;
const TOOL_BLAME =
  /\b(already (disappeared|gone|vanished|closed|dismissed)|(toast|message|banner|notification|alert)\s+(had\s+)?(already\s+)?(disappeared|vanished|faded|gone)|disappeared before|gone before|too (fast|quick)|timing (issue|problem)|race condition|(the )?(run )?tool (rejects?|rejected|cannot|can't|could not|couldn't|does not allow|doesn't allow|won't allow)|harness|automation (issue|problem|limitation)|rejects? a pass|would not (accept|allow) (a )?pass)\b/i;

export function failContradiction(actual: string | undefined): string | undefined {
  if (!actual) return undefined;
  if (PRODUCT_WORKED.test(actual))
    return "FAIL is not allowed when the actual result says the product behaved as expected: check again (message_appeared_since for short-lived messages, a longer waitMs, another check) or record INCONCLUSIVE with a toolIssue";
  if (TOOL_BLAME.test(actual))
    return "FAIL is not allowed when the actual result blames timing or the tool rather than the product: check again (message_appeared_since for short-lived messages, a longer waitMs, another check) or record INCONCLUSIVE with a toolIssue";
  return undefined;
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

  switch (input.status) {
    case "PASS": {
      if (facts.executedSteps === 0) v.push("PASS requires at least one executed step for this case");
      if (facts.evidenceCount === 0) v.push("PASS requires captured evidence");
      const deterministic = facts.assertions.filter((a) => a.method === "deterministic");
      if (deterministic.length === 0) v.push("PASS requires at least one deterministic assertion");
      if (facts.assertions.some((a) => !a.passed)) v.push("PASS is not allowed while an assertion failed");
      // A dependency orders the work; it does not veto a case whose own steps and assertions passed. A human tester
      // who reaches the state another way still checks the case. The plan notes the dependency on the result.
      break;
    }
    case "FAIL":
      if (facts.executedSteps === 0) v.push("FAIL requires at least one executed step for this case");
      if (blank(facts.expected)) v.push("FAIL requires an expected result");
      if (blank(input.actual)) v.push("FAIL requires the actual result");
      if (!input.failureClassification) v.push("FAIL requires a failure classification");
      {
        const contradiction = failContradiction(input.actual);
        if (contradiction) v.push(contradiction);
      }
      break;
    case "BLOCKED":
      if (blank(input.blocker)) v.push("BLOCKED requires a concrete blocker");
      if (input.blockedBy && !facts.dependencyStatuses.some((d) => d.caseId === input.blockedBy))
        v.push(
          `blockedBy ${input.blockedBy} is not a dependency of this case; add it with test_add_dependency first`,
        );
      break;
    case "INCONCLUSIVE":
      if (facts.executedSteps === 0) v.push("INCONCLUSIVE requires at least one executed step for this case");
      if (blank(input.toolIssue))
        v.push("INCONCLUSIVE requires a toolIssue: what the tool could not confirm");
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
