import type { ReportModel } from "./model";
import { type ReadableTest, readableReport } from "./view";

/** Markdown has no escaping for most characters; neutralise the ones that would change structure in tables/text. */
const md = (s: unknown) =>
  String(s ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/([\\`*_[\]|])/g, "\\$1")
    .replace(/<(?=[A-Za-z/!?])/g, "&lt;");

const ICON: Record<string, string> = {
  PASS: "✅",
  FAIL: "❌",
  BLOCKED: "⛔",
  INCONCLUSIVE: "❓",
  NOT_TESTED: "⏸️",
  SKIPPED: "↷",
  UNRESOLVED: "❔",
};

function testBlock(t: ReadableTest): string {
  const out = [
    `#### ${ICON[t.status] ?? ""} ${md(t.title)}`,
    "",
    `**Result:** ${t.label}`,
    "",
    `**Expected:** ${md(t.expected)}`,
    "",
    `**What happened:** ${md(t.happened)}`,
  ];
  if (t.note) out.push("", `**Note:** ${md(t.note)}`);
  return out.join("\n");
}

/**
 * The report as Markdown, with the same sections as the HTML and Word reports: a summary, the totals, then every test
 * with what was expected and what happened. Nothing about how the run worked, and no ids, hashes or file paths.
 */
export function renderMarkdown(model: ReportModel): string {
  const r = readableReport(model);
  const s: string[] = [`# ${md(r.title)}`, ""];
  if (r.subtitle) s.push(md(r.subtitle), "");
  s.push("## Summary", "", r.completeness, "");
  if (r.savedCopy) s.push(md(r.savedCopy), "");
  s.push(
    `| ${r.counts.map((c) => c.label).join(" | ")} | Total |`,
    `|${r.counts.map(() => " --- |").join("")} --- |`,
    `| ${r.counts.map((c) => c.count).join(" | ")} | ${r.total} |`,
    "",
  );
  if (r.index.length) {
    s.push("## Checklist", "", "| ID | Check | Result | Notes |", "| --- | --- | --- | --- |");
    for (const row of r.index)
      s.push(
        `| ${md(row.id)} | ${md(row.check)} | ${ICON[row.status] ?? ""} ${row.label} | ${md(row.notes)} |`,
      );
    s.push("");
  }
  const list = (heading: string, tests: ReadableTest[]) => {
    if (!tests.length) return;
    s.push(`## ${heading}`, "");
    for (const t of tests) s.push(`- ${ICON[t.status]} ${md(t.title)}: **${t.label}**`);
    s.push("");
  };
  list("Problems found", r.problems);
  list("Tool issues", r.toolIssues);
  list("Blocked", r.blocked);
  s.push("## Test results", "");
  if (!r.groups.length) s.push("_No tests were recorded._", "");
  for (const g of r.groups) {
    if (r.groups.length > 1) s.push(`### ${md(g.title)}`, "");
    s.push(g.tests.map(testBlock).join("\n\n"), "");
  }
  return `${s.join("\n").trimEnd()}\n`;
}
