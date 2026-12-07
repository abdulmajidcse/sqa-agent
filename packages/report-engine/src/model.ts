import { CASE_STATUSES, type CaseStatus } from "@sqa/shared";
import type {
  ApprovalRow,
  AssertionRow,
  DiscoveryRow,
  DownloadRow,
  EvidenceRow,
  RunEventRow,
  TestCaseRow,
  TestRunRow,
  TestStepRow,
  TestSuiteRow,
  WorkflowNodeRow,
  WorkflowTransitionRow,
} from "@sqa/storage";
import { coverageLedger, reconcile, type StatusTotals } from "@sqa/test-domain";

export interface ReportInput {
  run: TestRunRow;
  project: { id: string; name: string };
  environment: { name: string; baseUrl: string; kind: string; allowedDomains: string[] };
  suites: TestSuiteRow[];
  cases: TestCaseRow[];
  steps: TestStepRow[];
  assertions: AssertionRow[];
  evidence: EvidenceRow[];
  discoveries: DiscoveryRow[];
  approvals: ApprovalRow[];
  downloads: DownloadRow[];
  events: RunEventRow[];
  workflow: { nodes: WorkflowNodeRow[]; transitions: WorkflowTransitionRow[] };
  knowledgeSources: { ref: string; title: string }[];
  appVersion: string;
}

export interface ReportCase {
  id: string;
  suite: string;
  title: string;
  objective: string;
  priority: string;
  severity: string;
  status: CaseStatus | "UNRESOLVED";
  statusReason: string | null;
  expected: string;
  actual: string | null;
  failureClassification: string | null;
  blocker: string | null;
  dependsOn: string[];
  requirementRefs: string[];
  reproductionSteps: string[];
  assertions: { description: string; method: string; expected: string; actual: string; passed: boolean }[];
  evidence: { id: string; type: string; title: string; path: string | null; hash: string }[];
  startedAt: string | null;
  completedAt: string | null;
}

export interface ReportModel {
  schemaVersion: 1;
  generatedAt: string;
  generator: string;
  run: {
    id: string;
    goal: string;
    /** Report title the agent gave when it finished (what was tested), if any. */
    title: string | null;
    state: string;
    complete: boolean;
    completionNote: string;
    startedAt: string;
    endedAt: string | null;
    durationMs: number | null;
    stepCount: number;
    summary: string | null;
  };
  target: {
    project: string;
    environment: string;
    baseUrl: string;
    declaredKind: string;
    effectiveKind: string;
    allowedDomains: string[];
  };
  scope: string;
  safety: {
    productionMode: boolean;
    /** Action mode the run enforced (auto, read_only, ask, full). */
    actionMode: string;
    /** Plain-language description of what the agent was allowed to do. */
    actionPolicy: string;
    approvals: { action: string; decision: string | null; risk: string; at: string }[];
    policyExclusions: { tool: string; reason: string; at: string }[];
    blockedRequests: { method: string; url: string; reason: string }[];
  };
  totals: StatusTotals;
  reconciliation: { ok: boolean; problems: string[] };
  suites: { id: string; title: string; totals: StatusTotals }[];
  cases: ReportCase[];
  /** Item ids the brief listed, in its order (A1, A2, …); the readable report follows them. */
  briefIds: string[];
  /** Where the brief asked for the report to be saved, and whether the Markdown copy was written there. */
  savedCopy: { path: string; written: boolean; error?: string } | null;
  coverage: ReturnType<typeof coverageLedger>;
  workflow: {
    nodes: { key: string; label: string; kind: string; verification: string }[];
    transitions: { from: string; to: string; action: string; verification: string }[];
  };
  consoleErrors: { text: string; url?: string; evidenceId: string }[];
  networkFailures: { method: string; url: string; status?: number; error?: string; evidenceId: string }[];
  createdTestData: { description: string; at: string }[];
  downloads: { filename: string; mimeType: string; sizeBytes: number; sha256: string; state: string }[];
  cleanup: { status: string; notes: string[] };
  businessRuleSources: { ref: string; title: string }[];
  remainingRisks: string[];
  knownLimitations: string[];
}

const LIMITATIONS = [
  "Results cover only what the agent executed in this run's browser session; untested and not-tested areas are listed explicitly.",
  "Mutation detection uses element labels and form methods; in production mode the network guard additionally blocks unapproved non-GET requests.",
  "AI-assisted judgements are recorded as such and never on their own produce a PASS.",
];

/** What the agent was allowed to do, as it appears in every report format. */
export function describeActionPolicy(mode: string, productionMode: boolean): string {
  switch (mode) {
    case "read_only":
      return "Read-only (chosen by the user): changes, uploads and deletions were not executed; unapproved non-GET requests were blocked.";
    case "ask":
      return "Ask first (chosen by the user): every change, upload, download and deletion needed approval; unapproved non-GET requests were blocked.";
    case "autonomous":
      return "Autonomous (chosen by the user): every action within the allowed domains ran without approval.";
    case "full":
      return "Full access (chosen by the user): changes ran without approval; destructive actions still needed approval.";
    default:
      return productionMode
        ? "Automatic, production: reads allowed, changes needed approval, destructive actions denied, unapproved non-GET requests blocked."
        : "Automatic, non-production: changes allowed, destructive actions needed approval.";
  }
}

export function buildReportModel(input: ReportInput, now = new Date()): ReportModel {
  const suiteTitle = new Map(input.suites.map((s) => [s.id, s.title]));
  const stepsByCase = new Map<string, TestStepRow[]>();
  for (const s of input.steps)
    if (s.caseId) stepsByCase.set(s.caseId, [...(stepsByCase.get(s.caseId) ?? []), s]);

  const cases: ReportCase[] = input.cases.map((c) => ({
    id: c.id,
    suite: suiteTitle.get(c.suiteId) ?? c.suiteId,
    title: c.title,
    objective: c.objective,
    priority: c.priority,
    severity: c.severity,
    status: (c.status as CaseStatus | null) ?? "UNRESOLVED",
    statusReason: c.statusReason,
    expected: c.expected,
    actual: c.actual,
    failureClassification: c.failureClassification,
    blocker: c.blocker,
    dependsOn: c.dependsOn,
    requirementRefs: c.requirementRefs,
    reproductionSteps: (stepsByCase.get(c.id) ?? [])
      .filter((s) => s.tool.startsWith("browser_") || s.tool.startsWith("file_"))
      .map((s) => describeStep(s)),
    assertions: input.assertions
      .filter((a) => a.caseId === c.id)
      .map((a) => ({
        description: a.description,
        method: a.method,
        expected: a.expected,
        actual: a.actual,
        passed: a.passed,
      })),
    evidence: input.evidence
      .filter((e) => e.caseId === c.id)
      .map((e) => ({ id: e.id, type: e.type, title: e.title, path: e.storagePath, hash: e.contentHash })),
    startedAt: c.startedAt,
    completedAt: c.completedAt,
  }));

  const rec = reconcile(
    input.cases.map((c) => ({ id: c.id, suiteId: c.suiteId, status: c.status as CaseStatus | null })),
  );
  const casesMap = new Map(input.cases.map((c) => [c.id, { status: c.status as CaseStatus | null }]));
  const coverage = coverageLedger(
    input.discoveries.map((d) => ({
      id: d.id,
      kind: d.kind,
      title: d.title,
      verification: d.verification,
      coveredByCaseIds: d.coveredByCaseIds,
    })),
    casesMap,
  );

  const suites = input.suites.map((s) => {
    const r = reconcile(
      input.cases
        .filter((c) => c.suiteId === s.id)
        .map((c) => ({ id: c.id, suiteId: c.suiteId, status: c.status as CaseStatus | null })),
    );
    return { id: s.id, title: s.title, totals: r.totals };
  });

  const policyExclusions = input.steps
    .filter((s) => s.policyDecision === "deny")
    .map((s) => ({ tool: s.tool, reason: s.error ?? "denied by policy", at: s.createdAt }));
  const blockedRequests = input.events
    .filter((e) => e.type === "network_blocked")
    .map((e) => e.payload as { method: string; url: string; reason: string });

  const consoleErrors = input.evidence
    .filter((e) => e.type === "console_log" || e.type === "page_error")
    .flatMap((e) =>
      ((e.inline as { entries?: { text: string; url?: string }[] })?.entries ?? []).map((x) => ({
        ...x,
        evidenceId: e.id,
      })),
    );
  const networkFailures = input.evidence
    .filter((e) => e.type === "network_failure")
    .flatMap((e) =>
      (
        (e.inline as { entries?: { method: string; url: string; status?: number; error?: string }[] })
          ?.entries ?? []
      ).map((x) => ({
        ...x,
        evidenceId: e.id,
      })),
    );

  const createdTestData = input.events
    .filter((e) => e.type === "test_data_created")
    .map((e) => ({ description: (e.payload as { description: string }).description, at: e.createdAt }));

  const unresolvedNote = rec.totals.unresolved > 0 ? `${rec.totals.unresolved} case(s) have no result` : "";
  const complete = input.run.state === "COMPLETED" && rec.ok;
  const completionNote = complete
    ? "Run completed; every planned case has a recorded result."
    : `Run is not complete (state ${input.run.state}${unresolvedNote ? `; ${unresolvedNote}` : ""}).`;

  const remainingRisks: string[] = [];
  const untested = coverage.rows.filter((r) => r.state === "untested" || r.state === "planned_not_run");
  if (untested.length)
    remainingRisks.push(
      `${untested.length} discovered capability(ies) were not tested: ${untested.map((u) => u.title).join("; ")}.`,
    );
  const excluded = coverage.rows.filter((r) => r.state === "excluded_by_policy");
  if (excluded.length)
    remainingRisks.push(
      `${excluded.length} capability(ies) were excluded by safety policy and remain unverified.`,
    );
  if (rec.totals.FAIL)
    remainingRisks.push(`${rec.totals.FAIL} failing case(s) indicate defects or unstable behaviour.`);
  if (rec.totals.BLOCKED)
    remainingRisks.push(`${rec.totals.BLOCKED} case(s) were blocked and their behaviour is unknown.`);
  const businessUnknown = input.discoveries.filter((d) => d.verification === "business_unknown");
  if (businessUnknown.length || input.knowledgeSources.length === 0)
    remainingRisks.push(
      "Business correctness was not verified against approved requirements where no requirement was cited.",
    );

  const start = Date.parse(input.run.startedAt);
  const end = input.run.endedAt ? Date.parse(input.run.endedAt) : null;
  const productionMode =
    input.run.effectiveEnvironmentKind === "production" || input.run.effectiveEnvironmentKind === "unknown";

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    generator: `SQA Agent ${input.appVersion}`,
    run: {
      id: input.run.id,
      goal: input.run.goal,
      title:
        input.events
          .filter((e) => e.type === "report_title")
          .map((e) => String((e.payload as { title?: string }).title ?? ""))
          .filter(Boolean)
          .at(-1) ?? null,
      state: input.run.state,
      complete,
      completionNote,
      startedAt: input.run.startedAt,
      endedAt: input.run.endedAt,
      durationMs: end ? end - start : null,
      stepCount: input.run.stepCount,
      summary: input.run.summary,
    },
    target: {
      project: input.project.name,
      environment: input.environment.name,
      baseUrl: input.environment.baseUrl,
      declaredKind: input.environment.kind,
      effectiveKind: input.run.effectiveEnvironmentKind,
      allowedDomains: input.environment.allowedDomains,
    },
    scope: input.run.scope,
    safety: {
      productionMode,
      actionMode: input.run.actionMode ?? "auto",
      actionPolicy: describeActionPolicy(input.run.actionMode ?? "auto", productionMode),
      approvals: input.approvals.map((a) => ({
        action: a.requestedAction,
        decision: a.decision,
        risk: a.risk,
        at: a.createdAt,
      })),
      policyExclusions,
      blockedRequests,
    },
    totals: rec.totals,
    reconciliation: { ok: rec.ok, problems: rec.problems },
    suites,
    cases,
    briefIds: [
      ...new Set(
        input.events
          .filter((e) => e.type === "brief_checklist")
          .flatMap((e) => (e.payload as { ids?: string[] }).ids ?? []),
      ),
    ],
    savedCopy:
      (input.events.findLast((e) => e.type === "report_copy")?.payload as ReportModel["savedCopy"]) ?? null,
    coverage,
    workflow: {
      nodes: input.workflow.nodes.map((n) => ({
        key: n.key,
        label: n.label,
        kind: n.kind,
        verification: n.verification,
      })),
      transitions: input.workflow.transitions.map((t) => ({
        from: t.fromKey,
        to: t.toKey,
        action: t.action,
        verification: t.verification,
      })),
    },
    consoleErrors,
    networkFailures,
    createdTestData,
    downloads: input.downloads.map((d) => ({
      filename: d.filename,
      mimeType: d.mimeType,
      sizeBytes: d.sizeBytes,
      sha256: d.sha256,
      state: d.state,
    })),
    cleanup: {
      status: input.events.some((e) => e.type === "cleanup_completed") ? "completed" : "not_performed",
      notes: input.events
        .filter((e) => e.type === "cleanup_completed")
        .map((e) => String((e.payload as { note?: string }).note ?? "")),
    },
    businessRuleSources: input.knowledgeSources,
    remainingRisks,
    knownLimitations: LIMITATIONS,
  };
}

function describeStep(s: TestStepRow): string {
  const args = (s.arguments ?? {}) as Record<string, unknown>;
  const target = (args.targetName as string) ?? (args.elementId as string) ?? "";
  switch (s.tool) {
    case "browser_open":
      return `Open ${args.url as string}`;
    case "browser_new_tab":
      return args.url ? `Open ${args.url as string} in a new tab` : "Open a new tab";
    case "browser_fill":
      return `Fill "${target}" with ${args.value === "[REDACTED]" || args.secretRef ? "a stored secret" : JSON.stringify(args.value)}`;
    case "browser_click":
      return `Click "${target}"`;
    case "browser_select":
      return `Select ${JSON.stringify(args.values)} in "${target}"`;
    case "browser_press":
      return `Press ${args.key as string}`;
    case "file_upload":
      return `Upload fixture to "${target}"`;
    default:
      return `${s.tool.replace(/^browser_|^file_/, "").replaceAll("_", " ")}${target ? ` "${target}"` : ""}`;
  }
}

/** The totals in a model must reconcile with its cases; used as a self-check after rendering. */
export function verifyModelTotals(model: ReportModel): string[] {
  const problems: string[] = [];
  for (const s of CASE_STATUSES) {
    const n = model.cases.filter((c) => c.status === s).length;
    if (n !== model.totals[s]) problems.push(`${s}: totals say ${model.totals[s]}, cases say ${n}`);
  }
  if (model.cases.length !== model.totals.total)
    problems.push(`total: ${model.totals.total} vs ${model.cases.length} cases`);
  const suiteSum = model.suites.reduce((n, s) => n + s.totals.total, 0);
  if (suiteSum !== model.totals.total)
    problems.push(`suite totals sum to ${suiteSum}, not ${model.totals.total}`);
  return problems;
}
