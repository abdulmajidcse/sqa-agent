import { CASE_STATUSES } from "@sqa/shared";
import type { ReportCase, ReportModel } from "./model";

const esc = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

export function renderJson(model: ReportModel): string {
  return `${JSON.stringify(model, null, 2)}\n`;
}

/** XML 1.0 forbids most C0 control characters; strip them so JUnit consumers can parse the file. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const xml = (s: unknown) => esc(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

export function renderJunit(model: ReportModel): string {
  const bySuite = new Map<string, ReportCase[]>();
  for (const c of model.cases) bySuite.set(c.suite, [...(bySuite.get(c.suite) ?? []), c]);
  const secs = (c: ReportCase) =>
    c.startedAt && c.completedAt
      ? ((Date.parse(c.completedAt) - Date.parse(c.startedAt)) / 1000).toFixed(3)
      : "0";
  const suites = [...bySuite.entries()].map(([name, cases]) => {
    const failures = cases.filter((c) => c.status === "FAIL").length;
    const errors = cases.filter((c) => c.status === "BLOCKED").length;
    const skipped = cases.filter(
      (c) => c.status === "SKIPPED" || c.status === "NOT_TESTED" || c.status === "UNRESOLVED",
    ).length;
    const body = cases
      .map((c) => {
        let inner = "";
        if (c.status === "FAIL")
          inner = `<failure type="${xml(c.failureClassification)}" message="${xml(c.actual)}">Expected: ${xml(c.expected)}\nActual: ${xml(c.actual)}</failure>`;
        else if (c.status === "BLOCKED") inner = `<error type="BLOCKED" message="${xml(c.blocker)}"/>`;
        else if (c.status !== "PASS")
          inner = `<skipped message="${xml(`${c.status}: ${c.statusReason ?? ""}`)}"/>`;
        return `    <testcase classname="${xml(name)}" name="${xml(c.title)}" time="${secs(c)}">${inner}</testcase>`;
      })
      .join("\n");
    return `  <testsuite name="${xml(name)}" tests="${cases.length}" failures="${failures}" errors="${errors}" skipped="${skipped}">\n${body}\n  </testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${xml(model.run.goal)}" tests="${model.totals.total}" failures="${model.totals.FAIL}" errors="${model.totals.BLOCKED}">\n${suites.join("\n")}\n</testsuites>\n`;
}

const STATUS_COLOR: Record<string, string> = {
  PASS: "#067647",
  FAIL: "#b42318",
  BLOCKED: "#b54708",
  NOT_TESTED: "#475467",
  SKIPPED: "#6941c6",
  UNRESOLVED: "#b42318",
};

const badge = (status: string) =>
  `<span class="badge" style="--c:${STATUS_COLOR[status] ?? "#475467"}">${esc(status.replace("_", " "))}</span>`;

/**
 * Self-contained HTML. `evidenceHref` maps an evidence file to a link relative to the report file. With `print`, every
 * collapsible section is expanded and the light theme is forced, for PDF export.
 */
export function renderHtml(
  model: ReportModel,
  evidenceHref: (path: string) => string,
  options: { print?: boolean } = {},
): string {
  const t = model.totals;
  const details = options.print ? "<details open>" : "<details>";
  const section = (id: string, title: string, body: string) =>
    `<section id="${id}"><h2>${esc(title)}</h2>${body}</section>`;
  const list = (items: string[], empty: string) =>
    items.length
      ? `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>`
      : `<p class="muted">${esc(empty)}</p>`;
  const table = (head: string[], rows: string[][], empty: string) =>
    rows.length
      ? `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`
      : `<p class="muted">${esc(empty)}</p>`;
  const casesWith = (status: string) => model.cases.filter((c) => c.status === status);

  const caseBlock = (c: ReportCase) => `<article class="case" id="${esc(c.id)}">
<header>${badge(c.status)} <strong>${esc(c.title)}</strong> <span class="muted">${esc(c.suite)} · ${esc(c.priority)} · ${esc(c.severity)} · ${esc(c.id)}</span></header>
<p>${esc(c.objective)}</p>
<dl>
<dt>Expected</dt><dd>${esc(c.expected)}</dd>
${c.actual ? `<dt>Actual</dt><dd>${esc(c.actual)}</dd>` : ""}
${c.statusReason ? `<dt>Reason</dt><dd>${esc(c.statusReason)}</dd>` : ""}
${c.failureClassification ? `<dt>Classification</dt><dd>${esc(c.failureClassification)}</dd>` : ""}
${c.blocker ? `<dt>Blocker</dt><dd>${esc(c.blocker)}</dd>` : ""}
${c.dependsOn.length ? `<dt>Depends on</dt><dd>${c.dependsOn.map((d) => `<a href="#${esc(d)}">${esc(d)}</a>`).join(", ")}</dd>` : ""}
${c.requirementRefs.length ? `<dt>Requirements</dt><dd>${c.requirementRefs.map(esc).join(", ")}</dd>` : ""}
</dl>
${c.reproductionSteps.length ? `${details}<summary>Reproduction steps (${c.reproductionSteps.length})</summary><ol>${c.reproductionSteps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></details>` : ""}
${
  c.assertions.length
    ? `<details open><summary>Assertions</summary>${table(
        ["", "Assertion", "Method", "Expected", "Actual"],
        c.assertions.map((a) => [
          a.passed ? "✔" : "✘",
          esc(a.description),
          esc(a.method),
          esc(a.expected),
          esc(a.actual),
        ]),
        "",
      )}</details>`
    : ""
}
${
  c.evidence.length
    ? `${details}<summary>Evidence (${c.evidence.length})</summary><div class="evidence">${c.evidence
        .map((e) =>
          e.type === "screenshot" && e.path
            ? `<figure><a href="${esc(evidenceHref(e.path))}"><img loading="lazy" src="${esc(evidenceHref(e.path))}" alt="${esc(e.title)}"></a><figcaption>${esc(e.title)}</figcaption></figure>`
            : `<div class="ev">${esc(e.type)}: ${e.path ? `<a href="${esc(evidenceHref(e.path))}">${esc(e.title)}</a>` : esc(e.title)} <code>${esc(e.hash.slice(0, 12))}</code></div>`,
        )
        .join("")}</div></details>`
    : ""
}
</article>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'">
<title>SQA report · ${esc(model.target.project)}</title>
<style>
:root{--bg:#fff;--fg:#101828;--muted:#667085;--line:#eaecf0;--panel:#f9fafb}
${options.print ? "@page{margin:14mm}.case{break-inside:avoid}figure{width:200px}" : "@media (prefers-color-scheme:dark){:root{--bg:#0c111d;--fg:#f5f5f6;--muted:#94969c;--line:#1f242f;--panel:#161b26}}"}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:1100px;margin:0 auto;padding:32px 20px}h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--line)}
.muted{color:var(--muted)}.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;font-weight:600;color:#fff;background:var(--c)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px}.tile{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px}
.tile b{display:block;font-size:22px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
.case{border:1px solid var(--line);border-radius:8px;padding:14px;margin:10px 0;background:var(--panel)}dl{display:grid;grid-template-columns:140px 1fr;gap:4px 12px;margin:8px 0}dt{color:var(--muted)}dd{margin:0}
.evidence{display:flex;flex-wrap:wrap;gap:10px}figure{margin:0;width:260px}figure img{width:100%;border:1px solid var(--line);border-radius:6px}figcaption{font-size:12px;color:var(--muted)}
.alert{padding:10px 14px;border-radius:8px;border:1px solid}.alert.ok{border-color:#067647}.alert.bad{border-color:#b42318}code{font-size:12px}
@media (max-width:640px){dl{grid-template-columns:1fr}}
</style></head><body><main>
<h1>${esc(model.run.goal)}</h1>
<p class="muted">${esc(model.target.project)} · ${esc(model.target.environment)} · generated ${esc(model.generatedAt)} by ${esc(model.generator)}</p>

${section(
  "summary",
  "1. Executive summary",
  `<p class="alert ${model.run.complete ? "ok" : "bad"}">${esc(model.run.completionNote)}</p>
${model.run.summary ? `<p>${esc(model.run.summary)}</p>` : ""}
<div class="tiles">${CASE_STATUSES.map((s) => `<div class="tile">${badge(s)}<b>${t[s]}</b></div>`).join("")}<div class="tile">Total<b>${t.total}</b></div></div>
${model.reconciliation.ok ? "" : `<p class="alert bad">Reconciliation problems: ${model.reconciliation.problems.map(esc).join("; ")}</p>`}`,
)}
${section(
  "target",
  "2–6. Target, environment, provider, scope and safety",
  `<dl><dt>Target URL</dt><dd>${esc(model.target.baseUrl)}</dd><dt>Environment</dt><dd>${esc(model.target.environment)} — declared ${esc(model.target.declaredKind)}, enforced as <strong>${esc(model.target.effectiveKind)}</strong></dd>
<dt>Allowed domains</dt><dd>${model.target.allowedDomains.map(esc).join(", ")}</dd><dt>AI provider / model</dt><dd>${esc(model.provider.label)}</dd>
<dt>Scope</dt><dd>${esc(model.scope)}</dd><dt>Allowed actions</dt><dd>${esc(model.safety.actionPolicy)}</dd>
<dt>Run</dt><dd>${esc(model.run.id)} · state ${esc(model.run.state)} · ${model.run.stepCount} steps${model.run.durationMs !== null ? ` · ${Math.round(model.run.durationMs / 1000)}s` : ""} · tokens in ${model.run.tokens.input} / out ${model.run.tokens.output}</dd></dl>`,
)}
${section(
  "workflow",
  "7. Discovered workflow",
  `${table(
    ["State / page", "Kind", "Verification"],
    model.workflow.nodes.map((n) => [esc(n.label), esc(n.kind), esc(n.verification)]),
    "No workflow states were recorded.",
  )}
${
  model.workflow.transitions.length
    ? table(
        ["From", "Action", "To", "Verification"],
        model.workflow.transitions.map((x) => [esc(x.from), esc(x.action), esc(x.to), esc(x.verification)]),
        "",
      )
    : ""
}`,
)}
${section(
  "coverage",
  "8. Coverage ledger",
  `<p class="muted">${model.coverage.summary.discovered} discovered · ${model.coverage.summary.tested} tested · ${model.coverage.summary.blocked} blocked · ${model.coverage.summary.excludedByPolicy} excluded by policy · ${model.coverage.summary.plannedNotRun} planned but not run · ${model.coverage.summary.untested} untested</p>
${table(
  ["Capability", "Kind", "Coverage", "Cases"],
  model.coverage.rows.map((r) => [
    esc(r.title),
    esc(r.kind),
    esc(r.state.replaceAll("_", " ")),
    r.caseIds.map((id) => `<a href="#${esc(id)}">${esc(id)}</a>`).join(", "),
  ]),
  "No capabilities were recorded.",
)}`,
)}
${section(
  "suites",
  "9–10. Status totals and suite results",
  table(
    ["Suite", ...CASE_STATUSES, "Total"],
    model.suites.map((s) => [
      esc(s.title),
      ...CASE_STATUSES.map((x) => String(s.totals[x])),
      String(s.totals.total),
    ]),
    "No suites.",
  ),
)}
${section("failures", "12–14. Failures: expected versus actual", casesWith("FAIL").map(caseBlock).join("") || `<p class="muted">No failures.</p>`)}
${section("cases", "11. Case-by-case results", model.cases.map(caseBlock).join("") || `<p class="muted">No cases.</p>`)}
${section(
  "console",
  "16. Console and page errors",
  table(
    ["Message", "Source"],
    model.consoleErrors.map((c) => [esc(c.text), esc(c.url ?? "")]),
    "No console errors captured.",
  ),
)}
${section(
  "network",
  "17. Network failures",
  table(
    ["Method", "URL", "Status / error"],
    model.networkFailures.map((n) => [esc(n.method), esc(n.url), esc(n.status ?? n.error ?? "")]),
    "No failed requests captured.",
  ),
)}
${section(
  "blocked",
  "18. Blocked cases",
  list(
    casesWith("BLOCKED").map((c) => `<a href="#${esc(c.id)}">${esc(c.title)}</a> — ${esc(c.blocker)}`),
    "No blocked cases.",
  ),
)}
${section(
  "not-tested",
  "19. Not-tested cases",
  list(
    casesWith("NOT_TESTED").map(
      (c) => `<a href="#${esc(c.id)}">${esc(c.title)}</a> — ${esc(c.statusReason)}`,
    ),
    "No not-tested cases.",
  ),
)}
${section(
  "skipped",
  "20. Skipped cases",
  list(
    casesWith("SKIPPED").map((c) => `<a href="#${esc(c.id)}">${esc(c.title)}</a> — ${esc(c.statusReason)}`),
    "No skipped cases.",
  ),
)}
${section(
  "sources",
  "21. Business-rule sources",
  list(
    model.businessRuleSources.map((s) => `${esc(s.title)} <code>${esc(s.ref)}</code>`),
    "No approved business requirements were used; business correctness is not verified.",
  ),
)}
${section(
  "policy",
  "22. Policy exclusions and approvals",
  `${table(
    ["Tool", "Reason", "At"],
    model.safety.policyExclusions.map((p) => [esc(p.tool), esc(p.reason), esc(p.at)]),
    "No actions were denied by policy.",
  )}
${table(
  ["Approval requested", "Risk", "Decision", "At"],
  model.safety.approvals.map((a) => [esc(a.action), esc(a.risk), esc(a.decision ?? "pending"), esc(a.at)]),
  "No approvals were requested.",
)}
${
  model.safety.blockedRequests.length
    ? table(
        ["Blocked request", "URL", "Reason"],
        model.safety.blockedRequests.map((b) => [esc(b.method), esc(b.url), esc(b.reason)]),
        "",
      )
    : ""
}`,
)}
${section(
  "data",
  "23–24. Created test data and cleanup",
  `${list(
    model.createdTestData.map((d) => `${esc(d.description)} <span class="muted">${esc(d.at)}</span>`),
    "No test data was recorded as created.",
  )}<p>Cleanup: ${esc(model.cleanup.status.replace("_", " "))}</p>
${
  model.downloads.length
    ? table(
        ["Download", "Type", "Size", "SHA-256", "State"],
        model.downloads.map((d) => [
          esc(d.filename),
          esc(d.mimeType),
          String(d.sizeBytes),
          `<code>${esc(d.sha256.slice(0, 16))}</code>`,
          esc(d.state),
        ]),
        "",
      )
    : ""
}`,
)}
${section("risks", "25. Remaining risks", list(model.remainingRisks.map(esc), "None identified beyond the listed results."))}
${section("limitations", "26. Known limitations", list(model.knownLimitations.map(esc), ""))}
</main></body></html>
`;
}
