import { CASE_STATUSES } from "@sqa/shared";
import type { ReportCase, ReportModel } from "./model";

/** Markdown has no escaping for most characters; neutralise the ones that would change structure in tables/text. */
const md = (s: unknown) =>
  String(s ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/([\\`*_[\]|<>#])/g, "\\$1");

const table = (head: string[], rows: string[][], empty: string) =>
  rows.length
    ? [
        `| ${head.join(" | ")} |`,
        `|${head.map(() => " --- |").join("")}`,
        ...rows.map((r) => `| ${r.join(" | ")} |`),
      ].join("\n")
    : `_${empty}_`;

const list = (items: string[], empty: string) =>
  items.length ? items.map((i) => `- ${i}`).join("\n") : `_${empty}_`;

function caseBlock(c: ReportCase, evidenceHref?: (path: string) => string): string {
  const out = [
    `### ${c.status.replace("_", " ")} · ${md(c.title)}`,
    "",
    `${md(c.suite)} · ${md(c.priority)} · ${md(c.severity)} · \`${c.id}\``,
    "",
    md(c.objective),
    "",
    `- **Expected:** ${md(c.expected)}`,
  ];
  if (c.actual) out.push(`- **Actual:** ${md(c.actual)}`);
  if (c.statusReason) out.push(`- **Reason:** ${md(c.statusReason)}`);
  if (c.failureClassification) out.push(`- **Classification:** ${md(c.failureClassification)}`);
  if (c.blocker) out.push(`- **Blocker:** ${md(c.blocker)}`);
  if (c.dependsOn.length) out.push(`- **Depends on:** ${c.dependsOn.map((d) => `\`${d}\``).join(", ")}`);
  if (c.requirementRefs.length) out.push(`- **Requirements:** ${c.requirementRefs.map(md).join(", ")}`);
  if (c.reproductionSteps.length)
    out.push("", "**Reproduction steps**", "", ...c.reproductionSteps.map((s, i) => `${i + 1}. ${md(s)}`));
  if (c.assertions.length)
    out.push(
      "",
      table(
        ["", "Assertion", "Method", "Expected", "Actual"],
        c.assertions.map((a) => [
          a.passed ? "✔" : "✘",
          md(a.description),
          md(a.method),
          md(a.expected),
          md(a.actual),
        ]),
        "",
      ),
    );
  if (c.evidence.length)
    out.push(
      "",
      "**Evidence**",
      "",
      ...c.evidence.map((e) =>
        evidenceHref && e.path
          ? `- ${md(e.type)}: [${md(e.title)}](${encodeURI(evidenceHref(e.path))}) \`${e.hash.slice(0, 12)}\``
          : `- ${md(e.type)}: ${md(e.title)} \`${e.hash.slice(0, 12)}\``,
      ),
    );
  return out.join("\n");
}

/**
 * The report as Markdown, with the same sections as the HTML report. `evidenceHref`, when given, links evidence files;
 * an exported file that leaves the app's data directory usually has no evidence next to it, so links are optional.
 */
export function renderMarkdown(model: ReportModel, evidenceHref?: (path: string) => string): string {
  const t = model.totals;
  const casesWith = (status: string) => model.cases.filter((c) => c.status === status);
  const s: string[] = [];
  const section = (title: string, ...body: string[]) => s.push(`## ${title}`, "", ...body, "");

  s.push(
    `# ${md(model.run.goal)}`,
    "",
    `${md(model.target.project)} · ${md(model.target.environment)} · generated ${model.generatedAt} by ${md(model.generator)}`,
    "",
  );
  section(
    "1. Executive summary",
    `> ${md(model.run.completionNote)}`,
    ...(model.run.summary ? ["", md(model.run.summary)] : []),
    "",
    table(
      [...CASE_STATUSES.map((x) => x.replace("_", " ")), "Total"],
      [[...CASE_STATUSES.map((x) => String(t[x])), String(t.total)]],
      "",
    ),
    ...(model.reconciliation.ok
      ? []
      : ["", `**Reconciliation problems:** ${model.reconciliation.problems.map(md).join("; ")}`]),
  );
  section(
    "2–6. Target, environment, provider, scope and safety",
    `- **Target URL:** ${md(model.target.baseUrl)}`,
    `- **Environment:** ${md(model.target.environment)} — declared ${md(model.target.declaredKind)}, enforced as **${md(model.target.effectiveKind)}**`,
    `- **Allowed domains:** ${model.target.allowedDomains.map(md).join(", ")}`,
    `- **AI provider / model:** ${md(model.provider.label)}`,
    `- **Scope:** ${md(model.scope)}`,
    `- **Allowed actions:** ${md(model.safety.actionPolicy)}`,
    `- **Run:** \`${model.run.id}\` · state ${md(model.run.state)} · ${model.run.stepCount} steps${model.run.durationMs !== null ? ` · ${Math.round(model.run.durationMs / 1000)}s` : ""} · tokens in ${model.run.tokens.input} / out ${model.run.tokens.output}`,
  );
  section(
    "7. Discovered workflow",
    table(
      ["State / page", "Kind", "Verification"],
      model.workflow.nodes.map((n) => [md(n.label), md(n.kind), md(n.verification)]),
      "No workflow states were recorded.",
    ),
    ...(model.workflow.transitions.length
      ? [
          "",
          table(
            ["From", "Action", "To", "Verification"],
            model.workflow.transitions.map((x) => [md(x.from), md(x.action), md(x.to), md(x.verification)]),
            "",
          ),
        ]
      : []),
  );
  const cov = model.coverage.summary;
  section(
    "8. Coverage ledger",
    `${cov.discovered} discovered · ${cov.tested} tested · ${cov.blocked} blocked · ${cov.excludedByPolicy} excluded by policy · ${cov.plannedNotRun} planned but not run · ${cov.untested} untested`,
    "",
    table(
      ["Capability", "Kind", "Coverage", "Cases"],
      model.coverage.rows.map((r) => [
        md(r.title),
        md(r.kind),
        md(r.state.replaceAll("_", " ")),
        r.caseIds.map((id) => `\`${id}\``).join(", "),
      ]),
      "No capabilities were recorded.",
    ),
  );
  section(
    "9–10. Status totals and suite results",
    table(
      ["Suite", ...CASE_STATUSES.map((x) => x.replace("_", " ")), "Total"],
      model.suites.map((x) => [
        md(x.title),
        ...CASE_STATUSES.map((k) => String(x.totals[k])),
        String(x.totals.total),
      ]),
      "No suites.",
    ),
  );
  section(
    "12–14. Failures: expected versus actual",
    casesWith("FAIL")
      .map((c) => caseBlock(c, evidenceHref))
      .join("\n\n") || "_No failures._",
  );
  section(
    "11. Case-by-case results",
    model.cases.map((c) => caseBlock(c, evidenceHref)).join("\n\n") || "_No cases._",
  );
  section(
    "16. Console and page errors",
    table(
      ["Message", "Source"],
      model.consoleErrors.map((c) => [md(c.text), md(c.url ?? "")]),
      "No console errors captured.",
    ),
  );
  section(
    "17. Network failures",
    table(
      ["Method", "URL", "Status / error"],
      model.networkFailures.map((n) => [md(n.method), md(n.url), md(n.status ?? n.error ?? "")]),
      "No failed requests captured.",
    ),
  );
  section(
    "18. Blocked cases",
    list(
      casesWith("BLOCKED").map((c) => `${md(c.title)} — ${md(c.blocker)}`),
      "No blocked cases.",
    ),
  );
  section(
    "19. Not-tested cases",
    list(
      casesWith("NOT_TESTED").map((c) => `${md(c.title)} — ${md(c.statusReason)}`),
      "No not-tested cases.",
    ),
  );
  section(
    "20. Skipped cases",
    list(
      casesWith("SKIPPED").map((c) => `${md(c.title)} — ${md(c.statusReason)}`),
      "No skipped cases.",
    ),
  );
  section(
    "21. Business-rule sources",
    list(
      model.businessRuleSources.map((x) => `${md(x.title)} \`${x.ref}\``),
      "No approved business requirements were used; business correctness is not verified.",
    ),
  );
  section(
    "22. Policy exclusions and approvals",
    table(
      ["Tool", "Reason", "At"],
      model.safety.policyExclusions.map((p) => [md(p.tool), md(p.reason), md(p.at)]),
      "No actions were denied by policy.",
    ),
    "",
    table(
      ["Approval requested", "Risk", "Decision", "At"],
      model.safety.approvals.map((a) => [md(a.action), md(a.risk), md(a.decision ?? "pending"), md(a.at)]),
      "No approvals were requested.",
    ),
    ...(model.safety.blockedRequests.length
      ? [
          "",
          table(
            ["Blocked request", "URL", "Reason"],
            model.safety.blockedRequests.map((b) => [md(b.method), md(b.url), md(b.reason)]),
            "",
          ),
        ]
      : []),
  );
  section(
    "23–24. Created test data and cleanup",
    list(
      model.createdTestData.map((d) => `${md(d.description)} (${md(d.at)})`),
      "No test data was recorded as created.",
    ),
    "",
    `Cleanup: ${md(model.cleanup.status.replace("_", " "))}`,
    ...(model.downloads.length
      ? [
          "",
          table(
            ["Download", "Type", "Size", "SHA-256", "State"],
            model.downloads.map((d) => [
              md(d.filename),
              md(d.mimeType),
              String(d.sizeBytes),
              `\`${d.sha256.slice(0, 16)}\``,
              md(d.state),
            ]),
            "",
          ),
        ]
      : []),
  );
  section(
    "25. Remaining risks",
    list(model.remainingRisks.map(md), "None identified beyond the listed results."),
  );
  section("26. Known limitations", list(model.knownLimitations.map(md), ""));
  return `${s.join("\n").trimEnd()}\n`;
}
