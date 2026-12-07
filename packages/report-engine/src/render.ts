import type { ReportCase, ReportModel } from "./model";
import { type ReadableTest, readableReport, reportTitle, STATUS_LABEL } from "./view";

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
      (c) =>
        c.status === "SKIPPED" ||
        c.status === "NOT_TESTED" ||
        c.status === "INCONCLUSIVE" ||
        c.status === "UNRESOLVED",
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
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${xml(reportTitle(model))}" tests="${model.totals.total}" failures="${model.totals.FAIL}" errors="${model.totals.BLOCKED}">\n${suites.join("\n")}\n</testsuites>\n`;
}

const STATUS_COLOR: Record<string, string> = {
  PASS: "#067647",
  FAIL: "#b42318",
  BLOCKED: "#b54708",
  INCONCLUSIVE: "#a15c07",
  NOT_TESTED: "#475467",
  SKIPPED: "#6941c6",
  UNRESOLVED: "#b42318",
};

const badge = (status: string) =>
  `<span class="badge" style="--c:${STATUS_COLOR[status] ?? "#475467"}">${esc(STATUS_LABEL[status] ?? status)}</span>`;

/**
 * The readable report as self-contained HTML (also printed to PDF), with the same sections as the Markdown and Word
 * reports: a summary, the totals, then every test with what was expected and what happened. No ids, hashes, file
 * paths, screenshots or run internals; the JSON report keeps those.
 */
export function renderHtml(model: ReportModel): string {
  const r = readableReport(model);
  const test = (t: ReadableTest) => `<article class="case">
<header>${badge(t.status)} <strong>${esc(t.title)}</strong></header>
<dl><dt>Expected</dt><dd>${esc(t.expected)}</dd><dt>What happened</dt><dd>${esc(t.happened)}</dd>${
    t.note ? `<dt>Note</dt><dd>${esc(t.note)}</dd>` : ""
  }</dl>
</article>`;
  const list = (id: string, heading: string, tests: ReadableTest[]) =>
    tests.length
      ? `<section id="${id}"><h2>${heading}</h2><ul class="problems">${tests
          .map((t) => `<li>${badge(t.status)} ${esc(t.title)}</li>`)
          .join("")}</ul></section>`
      : "";
  const index = r.index.length
    ? `<section id="checklist"><h2>Checklist</h2><table class="index"><thead><tr><th>ID</th><th>Check</th><th>Result</th><th>Notes</th></tr></thead><tbody>${r.index
        .map(
          (row) =>
            `<tr><td>${esc(row.id)}</td><td>${esc(row.check)}</td><td>${badge(row.status)}</td><td>${esc(row.notes)}</td></tr>`,
        )
        .join("")}</tbody></table></section>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(r.title)}</title>
<style>
:root{--bg:#fff;--fg:#101828;--muted:#667085;--line:#eaecf0;--panel:#f9fafb}
@media screen and (prefers-color-scheme:dark){:root{--bg:#0c111d;--fg:#f5f5f6;--muted:#94969c;--line:#1f242f;--panel:#161b26}}
@page{margin:14mm}@media print{.case{break-inside:avoid}}
*{box-sizing:border-box}body{margin:0;font:14px/1.55 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:960px;margin:0 auto;padding:32px 20px}h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--line)}h3{font-size:15px;margin:22px 0 8px}
.muted{color:var(--muted)}.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;font-weight:600;color:#fff;background:var(--c)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px;margin-top:12px}.tile{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px}
.tile b{display:block;font-size:22px}
.case{border:1px solid var(--line);border-radius:8px;padding:14px;margin:10px 0;background:var(--panel)}dl{display:grid;grid-template-columns:130px 1fr;gap:6px 12px;margin:10px 0 0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
.alert{padding:10px 14px;border-radius:8px;border:1px solid}.alert.ok{border-color:#067647}.alert.bad{border-color:#b42318}
ul.problems{padding-left:20px}ul.problems li{margin:4px 0}
table.index{width:100%;border-collapse:collapse;font-size:13px}table.index th,table.index td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}table.index th{color:var(--muted);font-weight:600}
@media (max-width:640px){dl{grid-template-columns:1fr}}
</style></head><body><main>
<h1>${esc(r.title)}</h1>
${r.subtitle ? `<p class="muted">${esc(r.subtitle)}</p>` : ""}
<section id="summary"><h2>Summary</h2>
<p class="alert ${r.complete ? "ok" : "bad"}">${esc(r.completeness)}</p>
<div class="tiles">${r.counts.map((c) => `<div class="tile">${badge(c.status)}<b>${c.count}</b></div>`).join("")}<div class="tile">Total<b>${r.total}</b></div></div>
${r.savedCopy ? `<p class="muted">${esc(r.savedCopy)}</p>` : ""}
</section>
${index}
${list("problems", "Problems found", r.problems)}
${list("tool-issues", "Tool issues", r.toolIssues)}
${list("blocked", "Blocked", r.blocked)}
<section id="results"><h2>Test results</h2>
${r.groups.length ? "" : `<p class="muted">No tests were recorded.</p>`}
${r.groups
  .map((g) => `${r.groups.length > 1 ? `<h3>${esc(g.title)}</h3>` : ""}${g.tests.map(test).join("")}`)
  .join("")}
</section>
</main></body></html>
`;
}
