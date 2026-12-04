import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { analyzeFile, parseCsv, sniff } from "../src";

const dir = mkdtempSync(join(tmpdir(), "sqa-fa-"));
const file = (name: string, data: string | Uint8Array) => {
  const p = join(dir, name);
  writeFileSync(p, data);
  return p;
};

describe("file analysis", () => {
  it("parses quoted CSV", () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"'],
    ]);
  });
  it("analyses CSV structure", async () => {
    const r = await analyzeFile(
      file("o.csv", 'id,customer\nORD-1,"Acme, Inc"\nORD-2,B\n'),
      "o.csv",
      "text/csv",
    );
    expect(r).toMatchObject({
      kind: "csv",
      columns: ["id", "customer"],
      rowCount: 2,
      consistentColumns: true,
    });
  });
  it("flags executables disguised by extension", async () => {
    const r = await analyzeFile(
      file("report.pdf", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100)])),
      "report.pdf",
      "application/pdf",
    );
    expect(r).toMatchObject({
      kind: "executable",
      detectedMimeType: "application/x-executable",
      mimeMismatch: true,
    });
  });
  it("reads xlsx sheets without executing anything", async () => {
    const xlsx = zipSync({
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Orders" sheetId="1"/></sheets></workbook>'),
      "xl/sharedStrings.xml": strToU8("<sst><si><t>id</t></si><si><t>total</t></si></sst>"),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>7</v></c><c r="B2"><v>12.5</v></c></row></sheetData></worksheet>',
      ),
    });
    const r = await analyzeFile(file("o.xlsx", xlsx), "o.xlsx", "application/octet-stream");
    expect(r).toMatchObject({
      kind: "spreadsheet",
      sheets: [
        {
          name: "Orders",
          dimension: "A1:B2",
          rowCount: 2,
          preview: [
            ["id", "total"],
            ["7", "12.5"],
          ],
        },
      ],
    });
  });
  it("extracts PDF text", async () => {
    const pdf = minimalPdf("Invoice ORD-1001 total 42.50");
    const r = await analyzeFile(file("i.pdf", pdf), "i.pdf", "application/pdf");
    expect(r.kind).toBe("pdf");
    expect(r.pages).toBe(1);
    expect(String(r.text)).toContain("Invoice ORD-1001");
  });
  it("sniffs JSON and text", () => {
    expect(sniff(Buffer.from('{"a":1}'), "x.json")).toBe("application/json");
    expect(sniff(Buffer.from("hello"), "x.txt")).toBe("text/plain");
  });
});

/** Builds a valid one-page PDF with correct xref offsets. */
function minimalPdf(text: string) {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
