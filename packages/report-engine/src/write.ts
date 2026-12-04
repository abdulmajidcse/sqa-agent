import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { sha256 } from "@sqa/shared";
import { buildReportModel, type ReportInput, verifyModelTotals } from "./model";
import { renderHtml, renderJson, renderJunit } from "./render";

export interface WrittenReports {
  dir: string;
  files: { format: "html" | "json" | "junit" | "playwright"; path: string; sha256: string }[];
  model: ReturnType<typeof buildReportModel>;
}

/** Writes all report formats from one model and refuses to write if totals do not reconcile with cases. */
export function writeReports(input: ReportInput, reportDir: string, evidenceDir: string): WrittenReports {
  const model = buildReportModel(input);
  const problems = verifyModelTotals(model);
  if (problems.length) throw new Error(`report totals do not reconcile: ${problems.join("; ")}`);
  mkdirSync(reportDir, { recursive: true });
  const rel = relative(reportDir, evidenceDir);
  const outputs = [
    {
      format: "html" as const,
      name: "report.html",
      body: renderHtml(model, (p) => `${rel}/${p}`.replaceAll("\\", "/")),
    },
    { format: "json" as const, name: "report.json", body: renderJson(model) },
    { format: "junit" as const, name: "junit.xml", body: renderJunit(model) },
  ];
  const files = outputs.map((o) => {
    const path = join(reportDir, o.name);
    writeFileSync(path, o.body);
    return { format: o.format, path, sha256: sha256(o.body) };
  });
  return { dir: reportDir, files, model };
}
