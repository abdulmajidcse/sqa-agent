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
import type { ReportModel } from "./model";
import { type ReadableTest, readableReport } from "./view";

const STATUS_COLOR: Record<string, string> = {
  PASS: "067647",
  FAIL: "B42318",
  BLOCKED: "B54708",
  INCONCLUSIVE: "A15C07",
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

const bullet = (children: TextRun[]) => new Paragraph({ children, bullet: { level: 0 } });

function testBlock(t: ReadableTest): Paragraph[] {
  const out = [
    new Paragraph({
      heading: HeadingLevel.HEADING_4,
      children: [
        new TextRun({ text: `${t.label}  `, bold: true, color: STATUS_COLOR[t.status] ?? "475467" }),
        new TextRun(clean(t.title)),
      ],
    }),
    field("Expected", t.expected),
    field("What happened", t.happened),
  ];
  if (t.note) out.push(field("Note", t.note));
  return out;
}

/**
 * The report as a Word document (.docx), with the same sections as the HTML and Markdown reports: a summary, the
 * totals, then every test with what was expected and what happened.
 */
export async function renderDocx(model: ReportModel): Promise<Buffer> {
  const r = readableReport(model);
  const children: (Paragraph | Table)[] = [heading(r.title, HeadingLevel.TITLE)];
  if (r.subtitle) children.push(p(r.subtitle, { color: "667085" }));
  children.push(
    heading("Summary", HeadingLevel.HEADING_2),
    p(r.completeness, { bold: true, color: r.complete ? "067647" : "B42318" }),
  );
  if (r.savedCopy) children.push(p(r.savedCopy, { color: "667085" }));
  const cell = (text: string, header = false) =>
    new TableCell({
      children: [new Paragraph({ children: [new TextRun({ text: clean(text), bold: header, size: 18 })] })],
      ...(header ? { shading: { type: ShadingType.CLEAR, color: "auto", fill: "F2F4F7" } } : {}),
    });
  children.push(
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          tableHeader: true,
          children: [...r.counts.map((c) => cell(c.label, true)), cell("Total", true)],
        }),
        new TableRow({ children: [...r.counts.map((c) => cell(String(c.count))), cell(String(r.total))] }),
      ],
    }),
    new Paragraph(""),
  );
  if (r.index.length) {
    children.push(
      heading("Checklist", HeadingLevel.HEADING_2),
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          new TableRow({
            tableHeader: true,
            children: ["ID", "Check", "Result", "Notes"].map((h) => cell(h, true)),
          }),
          ...r.index.map(
            (row) =>
              new TableRow({ children: [cell(row.id), cell(row.check), cell(row.label), cell(row.notes)] }),
          ),
        ],
      }),
      new Paragraph(""),
    );
  }
  const list = (title: string, tests: ReadableTest[]) => {
    if (!tests.length) return;
    children.push(heading(title, HeadingLevel.HEADING_2));
    for (const t of tests)
      children.push(
        bullet([
          new TextRun({ text: `${t.label}: `, bold: true, color: STATUS_COLOR[t.status] ?? "475467" }),
          new TextRun(clean(t.title)),
        ]),
      );
  };
  list("Problems found", r.problems);
  list("Tool issues", r.toolIssues);
  list("Blocked", r.blocked);
  children.push(heading("Test results", HeadingLevel.HEADING_2));
  if (!r.groups.length) children.push(p("No tests were recorded.", { italics: true, color: "667085" }));
  for (const g of r.groups) {
    if (r.groups.length > 1) children.push(heading(g.title, HeadingLevel.HEADING_3));
    for (const t of g.tests) children.push(...testBlock(t));
  }

  const doc = new Document({
    title: clean(r.title),
    creator: "SQA report",
    description: clean(r.title),
    styles: { default: { document: { run: { font: "Calibri", size: 21 } } } },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}
