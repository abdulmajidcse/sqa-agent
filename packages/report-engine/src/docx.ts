import { CASE_STATUSES } from "@sqa/shared";
import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import type { ReportCase, ReportModel } from "./model";

const STATUS_COLOR: Record<string, string> = {
  PASS: "067647",
  FAIL: "B42318",
  BLOCKED: "B54708",
  NOT_TESTED: "475467",
  SKIPPED: "6941C6",
  UNRESOLVED: "B42318",
};

/** Word rejects most C0 control characters in text; strip them like the JUnit writer does. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const clean = (s: unknown) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

const p = (text: unknown, opts: { bold?: boolean; italics?: boolean; color?: string } = {}) =>
  new Paragraph({ children: [new TextRun({ text: clean(text), ...opts })] });

const field = (label: string, value: unknown) =>
  new Paragraph({ children: [new TextRun({ text: `${label}: `, bold: true }), new TextRun(clean(value))] });

const heading = (text: string, level: (typeof HeadingLevel)[keyof typeof HeadingLevel]) =>
  new Paragraph({ text: clean(text), heading: level });

const bullet = (text: unknown) => new Paragraph({ text: clean(text), bullet: { level: 0 } });

const list = (items: string[], empty: string) =>
  items.length ? items.map(bullet) : [p(empty, { italics: true, color: "667085" })];

function table(head: string[], rows: string[][], empty: string): (Paragraph | Table)[] {
  if (!rows.length) return [p(empty, { italics: true, color: "667085" })];
  const cell = (text: string, header = false) =>
    new TableCell({
      children: [new Paragraph({ children: [new TextRun({ text: clean(text), bold: header, size: 18 })] })],
      ...(header ? { shading: { type: ShadingType.CLEAR, color: "auto", fill: "F2F4F7" } } : {}),
    });
  return [
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({ tableHeader: true, children: head.map((h) => cell(h, true)) }),
        ...rows.map((r) => new TableRow({ children: r.map((c) => cell(c)) })),
      ],
    }),
    new Paragraph(""),
  ];
}

function caseBlock(c: ReportCase): (Paragraph | Table)[] {
  const out: (Paragraph | Table)[] = [
    new Paragraph({
      heading: HeadingLevel.HEADING_3,
      children: [
        new TextRun({
          text: `${c.status.replace("_", " ")}  `,
          bold: true,
          color: STATUS_COLOR[c.status] ?? "475467",
        }),
        new TextRun(clean(c.title)),
      ],
    }),
    p(`${c.suite} · ${c.priority} · ${c.severity} · ${c.id}`, { color: "667085" }),
    p(c.objective),
    field("Expected", c.expected),
  ];
  if (c.actual) out.push(field("Actual", c.actual));
  if (c.statusReason) out.push(field("Reason", c.statusReason));
  if (c.failureClassification) out.push(field("Classification", c.failureClassification));
  if (c.blocker) out.push(field("Blocker", c.blocker));
  if (c.dependsOn.length) out.push(field("Depends on", c.dependsOn.join(", ")));
  if (c.requirementRefs.length) out.push(field("Requirements", c.requirementRefs.join(", ")));
  if (c.reproductionSteps.length)
    out.push(
      p("Reproduction steps", { bold: true }),
      ...c.reproductionSteps.map((s, i) => p(`${i + 1}. ${s}`)),
    );
  if (c.assertions.length)
    out.push(
      ...table(
        ["", "Assertion", "Method", "Expected", "Actual"],
        c.assertions.map((a) => [a.passed ? "✔" : "✘", a.description, a.method, a.expected, a.actual]),
        "",
      ),
    );
  if (c.evidence.length)
    out.push(
      p(`Evidence (${c.evidence.length})`, { bold: true }),
      ...c.evidence.map((e) => bullet(`${e.type}: ${e.title} (${e.hash.slice(0, 12)})`)),
    );
  return out;
}

/** The report as a Word document (.docx), with the same sections as the HTML report. */
export async function renderDocx(model: ReportModel): Promise<Buffer> {
  const t = model.totals;
  const casesWith = (status: string) => model.cases.filter((c) => c.status === status);
  const children: (Paragraph | Table)[] = [];
  const section = (title: string, ...body: (Paragraph | Table)[]) =>
    children.push(heading(title, HeadingLevel.HEADING_2), ...body);

  children.push(
    heading(model.run.goal, HeadingLevel.TITLE),
    p(
      `${model.target.project} · ${model.target.environment} · generated ${model.generatedAt} by ${model.generator}`,
      {
        color: "667085",
      },
    ),
  );
  section(
    "1. Executive summary",
    p(model.run.completionNote, { bold: true, color: model.run.complete ? "067647" : "B42318" }),
    ...(model.run.summary ? [p(model.run.summary)] : []),
    ...table(
      [...CASE_STATUSES.map((x) => x.replace("_", " ")), "Total"],
      [[...CASE_STATUSES.map((x) => String(t[x])), String(t.total)]],
      "",
    ),
    ...(model.reconciliation.ok
      ? []
      : [p(`Reconciliation problems: ${model.reconciliation.problems.join("; ")}`, { color: "B42318" })]),
  );
  section(
    "2–6. Target, environment, provider, scope and safety",
    field("Target URL", model.target.baseUrl),
    field(
      "Environment",
      `${model.target.environment} — declared ${model.target.declaredKind}, enforced as ${model.target.effectiveKind}`,
    ),
    field("Allowed domains", model.target.allowedDomains.join(", ")),
    field("AI provider / model", model.provider.label),
    field("Scope", model.scope),
    field("Allowed actions", model.safety.actionPolicy),
    field(
      "Run",
      `${model.run.id} · state ${model.run.state} · ${model.run.stepCount} steps${model.run.durationMs !== null ? ` · ${Math.round(model.run.durationMs / 1000)}s` : ""} · tokens in ${model.run.tokens.input} / out ${model.run.tokens.output}`,
    ),
  );
  section(
    "7. Discovered workflow",
    ...table(
      ["State / page", "Kind", "Verification"],
      model.workflow.nodes.map((n) => [n.label, n.kind, n.verification]),
      "No workflow states were recorded.",
    ),
    ...(model.workflow.transitions.length
      ? table(
          ["From", "Action", "To", "Verification"],
          model.workflow.transitions.map((x) => [x.from, x.action, x.to, x.verification]),
          "",
        )
      : []),
  );
  const cov = model.coverage.summary;
  section(
    "8. Coverage ledger",
    p(
      `${cov.discovered} discovered · ${cov.tested} tested · ${cov.blocked} blocked · ${cov.excludedByPolicy} excluded by policy · ${cov.plannedNotRun} planned but not run · ${cov.untested} untested`,
      { color: "667085" },
    ),
    ...table(
      ["Capability", "Kind", "Coverage", "Cases"],
      model.coverage.rows.map((r) => [r.title, r.kind, r.state.replaceAll("_", " "), r.caseIds.join(", ")]),
      "No capabilities were recorded.",
    ),
  );
  section(
    "9–10. Status totals and suite results",
    ...table(
      ["Suite", ...CASE_STATUSES.map((x) => x.replace("_", " ")), "Total"],
      model.suites.map((x) => [
        x.title,
        ...CASE_STATUSES.map((k) => String(x.totals[k])),
        String(x.totals.total),
      ]),
      "No suites.",
    ),
  );
  const failures = casesWith("FAIL");
  section(
    "12–14. Failures: expected versus actual",
    ...(failures.length ? failures.flatMap(caseBlock) : [p("No failures.", { italics: true })]),
  );
  section(
    "11. Case-by-case results",
    ...(model.cases.length ? model.cases.flatMap(caseBlock) : [p("No cases.", { italics: true })]),
  );
  section(
    "16. Console and page errors",
    ...table(
      ["Message", "Source"],
      model.consoleErrors.map((c) => [c.text, c.url ?? ""]),
      "No console errors captured.",
    ),
  );
  section(
    "17. Network failures",
    ...table(
      ["Method", "URL", "Status / error"],
      model.networkFailures.map((n) => [n.method, n.url, String(n.status ?? n.error ?? "")]),
      "No failed requests captured.",
    ),
  );
  section(
    "18. Blocked cases",
    ...list(
      casesWith("BLOCKED").map((c) => `${c.title} — ${c.blocker}`),
      "No blocked cases.",
    ),
  );
  section(
    "19. Not-tested cases",
    ...list(
      casesWith("NOT_TESTED").map((c) => `${c.title} — ${c.statusReason ?? ""}`),
      "No not-tested cases.",
    ),
  );
  section(
    "20. Skipped cases",
    ...list(
      casesWith("SKIPPED").map((c) => `${c.title} — ${c.statusReason ?? ""}`),
      "No skipped cases.",
    ),
  );
  section(
    "21. Business-rule sources",
    ...list(
      model.businessRuleSources.map((x) => `${x.title} (${x.ref})`),
      "No approved business requirements were used; business correctness is not verified.",
    ),
  );
  section(
    "22. Policy exclusions and approvals",
    ...table(
      ["Tool", "Reason", "At"],
      model.safety.policyExclusions.map((x) => [x.tool, x.reason, x.at]),
      "No actions were denied by policy.",
    ),
    ...table(
      ["Approval requested", "Risk", "Decision", "At"],
      model.safety.approvals.map((a) => [a.action, a.risk, a.decision ?? "pending", a.at]),
      "No approvals were requested.",
    ),
    ...(model.safety.blockedRequests.length
      ? table(
          ["Blocked request", "URL", "Reason"],
          model.safety.blockedRequests.map((b) => [b.method, b.url, b.reason]),
          "",
        )
      : []),
  );
  section(
    "23–24. Created test data and cleanup",
    ...list(
      model.createdTestData.map((d) => `${d.description} (${d.at})`),
      "No test data was recorded as created.",
    ),
    field("Cleanup", model.cleanup.status.replace("_", " ")),
    ...(model.downloads.length
      ? table(
          ["Download", "Type", "Size", "SHA-256", "State"],
          model.downloads.map((d) => [
            d.filename,
            d.mimeType,
            String(d.sizeBytes),
            d.sha256.slice(0, 16),
            d.state,
          ]),
          "",
        )
      : []),
  );
  section("25. Remaining risks", ...list(model.remainingRisks, "None identified beyond the listed results."));
  section("26. Known limitations", ...list(model.knownLimitations, ""));

  const doc = new Document({
    title: clean(`SQA report · ${model.target.project}`),
    creator: clean(model.generator),
    description: clean(model.run.goal),
    styles: { default: { document: { run: { font: "Calibri", size: 21 } } } },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}
