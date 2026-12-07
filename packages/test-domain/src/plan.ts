import {
  CASE_STATUSES,
  type CaseStatus,
  type FailureClassification,
  newId,
  type Priority,
  type Severity,
} from "@sqa/shared";
import { type CaseFacts, checkResolution, type ResolutionInput, type RuleCheck } from "./rules";

export interface SuiteRecord {
  id: string;
  title: string;
  objective: string;
  ordinal: number;
}

export interface CaseRecord {
  id: string;
  suiteId: string;
  ordinal: number;
  title: string;
  objective: string;
  priority: Priority;
  severity: Severity;
  preconditions: string[];
  testData: Record<string, string>;
  expected: string;
  actual: string | null;
  status: CaseStatus | null;
  statusReason: string | null;
  failureClassification: FailureClassification | null;
  blocker: string | null;
  requirementRefs: string[];
  dependsOn: string[];
  startedAt: string | null;
  completedAt: string | null;
}

export interface DiscoveryRecord {
  id: string;
  kind: string;
  title: string;
  verification: string;
  coveredByCaseIds: string[];
}

export type NewCase = Pick<CaseRecord, "suiteId" | "title" | "objective" | "expected"> &
  Partial<
    Pick<CaseRecord, "priority" | "severity" | "preconditions" | "testData" | "requirementRefs" | "dependsOn">
  >;

export class PlanError extends Error {}

/**
 * In-memory test plan for one run. The agent runtime persists every mutation; this class owns the invariants.
 */
export class TestPlan {
  readonly suites = new Map<string, SuiteRecord>();
  readonly cases = new Map<string, CaseRecord>();
  currentCaseId: string | undefined;

  static restore(suites: SuiteRecord[], cases: CaseRecord[]): TestPlan {
    const plan = new TestPlan();
    for (const s of suites) plan.suites.set(s.id, s);
    for (const c of cases) plan.cases.set(c.id, c);
    return plan;
  }

  createSuite(title: string, objective = ""): SuiteRecord {
    const duplicate = [...this.suites.values()].find(
      (s) => s.title.toLowerCase() === title.trim().toLowerCase(),
    );
    if (duplicate) return duplicate;
    const suite = { id: newId("suite"), title: title.trim(), objective, ordinal: this.suites.size + 1 };
    this.suites.set(suite.id, suite);
    return suite;
  }

  createCase(input: NewCase): CaseRecord {
    if (!this.suites.has(input.suiteId)) throw new PlanError(`unknown suite ${input.suiteId}`);
    const dependsOn = input.dependsOn ?? [];
    for (const dep of dependsOn) if (!this.cases.has(dep)) throw new PlanError(`unknown dependency ${dep}`);
    const record: CaseRecord = {
      id: newId("case"),
      suiteId: input.suiteId,
      ordinal: this.cases.size + 1,
      title: input.title.trim(),
      objective: input.objective,
      priority: input.priority ?? "P2",
      severity: input.severity ?? "major",
      preconditions: input.preconditions ?? [],
      testData: input.testData ?? {},
      expected: input.expected,
      actual: null,
      status: null,
      statusReason: null,
      failureClassification: null,
      blocker: null,
      requirementRefs: input.requirementRefs ?? [],
      dependsOn,
      startedAt: null,
      completedAt: null,
    };
    this.cases.set(record.id, record);
    return record;
  }

  getCase(id: string): CaseRecord {
    const c = this.cases.get(id);
    if (!c) throw new PlanError(`unknown case ${id}`);
    return c;
  }

  updateCase(
    id: string,
    patch: Partial<
      Pick<
        CaseRecord,
        | "title"
        | "objective"
        | "expected"
        | "priority"
        | "severity"
        | "preconditions"
        | "testData"
        | "requirementRefs"
      >
    >,
  ) {
    const c = this.getCase(id);
    Object.assign(c, patch);
    return c;
  }

  addDependency(caseId: string, dependsOn: string) {
    const c = this.getCase(caseId);
    this.getCase(dependsOn);
    if (caseId === dependsOn || this.dependsTransitively(dependsOn, caseId))
      throw new PlanError("dependency would create a cycle");
    if (!c.dependsOn.includes(dependsOn)) c.dependsOn.push(dependsOn);
    return c;
  }

  private dependsTransitively(from: string, target: string, seen = new Set<string>()): boolean {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (this.cases.get(from)?.dependsOn ?? []).some((d) => this.dependsTransitively(d, target, seen));
  }

  startCase(id: string, now = new Date().toISOString()) {
    const c = this.getCase(id);
    c.startedAt ??= now;
    this.currentCaseId = id;
    return c;
  }

  dependencyStatuses(id: string) {
    return this.getCase(id).dependsOn.map((d) => ({ caseId: d, status: this.getCase(d).status }));
  }

  /** Applies a resolution only if the facts support it. */
  resolve(
    id: string,
    input: ResolutionInput,
    facts: Omit<CaseFacts, "expected" | "dependencyStatuses">,
    now = new Date().toISOString(),
  ): RuleCheck & { record: CaseRecord } {
    const c = this.getCase(id);
    const check = checkResolution(input, {
      ...facts,
      expected: c.expected,
      dependencyStatuses: this.dependencyStatuses(id),
    });
    if (!check.ok) return { ...check, record: c };
    c.status = input.status;
    c.actual = input.actual ?? c.actual;
    c.statusReason =
      input.status === "INCONCLUSIVE"
        ? `tool issue: ${input.toolIssue!.trim()}`
        : input.status === "BLOCKED" && input.blockedBy
          ? [
              input.reason,
              `blocked by ${this.getCase(input.blockedBy).title} (${input.blockedBy}), which was ${this.getCase(input.blockedBy).status ?? "not resolved"}`,
            ]
              .filter(Boolean)
              .join("; ")
          : (input.reason ?? (input.skipBasis ? `${input.skipBasis}` : null));
    const notPassed = this.dependencyStatuses(id).filter((d) => d.status !== "PASS");
    if (input.status === "PASS" && notPassed.length)
      c.statusReason = [
        c.statusReason,
        `verified on its own; dependency ${notPassed.map((d) => `${d.caseId} was ${d.status ?? "not resolved"}`).join(", ")}`,
      ]
        .filter(Boolean)
        .join("; ");
    c.blocker = input.status === "BLOCKED" ? input.blocker! : null;
    c.failureClassification = input.status === "FAIL" ? input.failureClassification! : null;
    c.completedAt = now;
    if (this.currentCaseId === id) this.currentCaseId = undefined;
    return { ok: true, record: c };
  }

  unresolved(): CaseRecord[] {
    return [...this.cases.values()].filter((c) => c.status === null);
  }

  /**
   * Closes every unresolved case honestly at the end of a run: NOT_TESTED, with the dependency that stopped it when
   * there is one. Never produces PASS.
   */
  closeUnresolved(defaultReason: string, now = new Date().toISOString()): CaseRecord[] {
    const closed: CaseRecord[] = [];
    // Ordinal order so that a dependency is closed before its dependents.
    for (const c of [...this.cases.values()].sort((a, b) => a.ordinal - b.ordinal)) {
      if (c.status !== null) continue;
      const stopped = c.dependsOn.map((d) => this.getCase(d)).find((d) => d.status !== "PASS");
      c.status = "NOT_TESTED";
      c.statusReason = stopped
        ? `dependency "${stopped.title}" (${stopped.id}) was ${stopped.status ?? "not resolved"}`
        : defaultReason;
      c.completedAt = now;
      closed.push(c);
    }
    this.currentCaseId = undefined;
    return closed;
  }

  /**
   * Reopens cases an earlier part of the run never reached (closed NOT_TESTED because the run stopped), so a follow-up
   * in the same chat can test them. Cases with a verdict stay as they are.
   */
  reopenNeverRan(): CaseRecord[] {
    const reopened = [...this.cases.values()].filter((c) => neverRan(c));
    for (const c of reopened) {
      c.status = null;
      c.statusReason = null;
      c.completedAt = null;
    }
    return reopened;
  }
}

/** Reasons a run gives cases it never reached (`closeUnresolved`), as opposed to a verdict on the case itself. */
const NEVER_RAN = /^(not run|run failed|run was cancelled|dependency ")/;

export function neverRan(c: Pick<CaseRecord, "status" | "statusReason">) {
  return c.status === "NOT_TESTED" && NEVER_RAN.test(c.statusReason ?? "");
}

export type StatusTotals = Record<CaseStatus, number> & { total: number; unresolved: number };

export function totals(cases: Iterable<Pick<CaseRecord, "status">>): StatusTotals {
  const t = {
    PASS: 0,
    FAIL: 0,
    BLOCKED: 0,
    INCONCLUSIVE: 0,
    NOT_TESTED: 0,
    SKIPPED: 0,
    total: 0,
    unresolved: 0,
  } as StatusTotals;
  for (const c of cases) {
    t.total++;
    if (c.status === null) t.unresolved++;
    else t[c.status]++;
  }
  return t;
}

export interface Reconciliation {
  ok: boolean;
  totals: StatusTotals;
  problems: string[];
}

/** Checks that totals derived elsewhere (e.g. a report) match the case-level results exactly. */
export function reconcile(
  cases: Pick<CaseRecord, "id" | "status" | "suiteId">[],
  claimed?: Partial<StatusTotals>,
): Reconciliation {
  const t = totals(cases);
  const problems: string[] = [];
  const sum = CASE_STATUSES.reduce((n, s) => n + t[s], 0) + t.unresolved;
  if (sum !== t.total) problems.push(`status sum ${sum} does not equal case total ${t.total}`);
  if (t.unresolved > 0) problems.push(`${t.unresolved} case(s) have no result`);
  if (claimed) {
    for (const key of [...CASE_STATUSES, "total", "unresolved"] as const) {
      if (claimed[key] !== undefined && claimed[key] !== t[key])
        problems.push(`claimed ${key}=${claimed[key]} but case-level results give ${t[key]}`);
    }
  }
  return { ok: problems.length === 0, totals: t, problems };
}

export type CoverageState = "tested" | "blocked" | "excluded_by_policy" | "planned_not_run" | "untested";

export interface CoverageRow {
  discoveryId: string;
  title: string;
  kind: string;
  state: CoverageState;
  caseIds: string[];
}

/** Every discovery appears in the ledger, whether or not any case covers it. */
export function coverageLedger(
  discoveries: DiscoveryRecord[],
  cases: Map<string, Pick<CaseRecord, "status">>,
) {
  const rows: CoverageRow[] = discoveries.map((d) => {
    const statuses = d.coveredByCaseIds.map((id) => cases.get(id)?.status ?? null);
    let state: CoverageState;
    if (statuses.some((s) => s === "PASS" || s === "FAIL")) state = "tested";
    else if (d.verification === "not_executed_policy" || statuses.some((s) => s === "SKIPPED"))
      state = "excluded_by_policy";
    else if (statuses.some((s) => s === "BLOCKED") || d.verification === "external_blocked")
      state = "blocked";
    else if (statuses.length > 0) state = "planned_not_run";
    else state = "untested";
    return { discoveryId: d.id, title: d.title, kind: d.kind, state, caseIds: d.coveredByCaseIds };
  });
  const count = (s: CoverageState) => rows.filter((r) => r.state === s).length;
  return {
    rows,
    summary: {
      discovered: rows.length,
      tested: count("tested"),
      blocked: count("blocked"),
      excludedByPolicy: count("excluded_by_policy"),
      plannedNotRun: count("planned_not_run"),
      untested: count("untested"),
    },
  };
}
