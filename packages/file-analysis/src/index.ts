import { readFileSync, statSync } from "node:fs";
import { sha256 } from "@sqa/shared";
import { strFromU8, unzipSync } from "fflate";

export interface AnalysisOptions {
  maxPreviewChars?: number;
  maxRows?: number;
}

/** Type sniffing from content, never trusting the extension alone. */
export function sniff(data: Buffer, filename: string): string {
  if (data.subarray(0, 5).toString() === "%PDF-") return "application/pdf";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 4).toString() === "GIF8") return "image/gif";
  if (data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    if (/\.xlsx$/i.test(filename)) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    if (/\.docx$/i.test(filename))
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    return "application/zip";
  }
  if (
    data.subarray(0, 2).toString() === "MZ" ||
    data.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
    data.subarray(0, 4).equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))
  )
    return "application/x-executable";
  const head = data.subarray(0, 8192);
  if (head.includes(0)) return "application/octet-stream";
  const text = head.toString("utf8").trimStart();
  if ((text.startsWith("{") || text.startsWith("[")) && /\.json$/i.test(filename)) return "application/json";
  if (/\.csv$/i.test(filename)) return "text/csv";
  if (/\.md$/i.test(filename)) return "text/markdown";
  if (text.startsWith("{") || text.startsWith("[")) return "application/json";
  if (/^<!doctype html|^<html/i.test(text)) return "text/html";
  return "text/plain";
}

/** RFC 4180-ish CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string, maxRows = 10_000): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length >= maxRows) return rows;
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function xmlText(xml: string) {
  return xml
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const ZIP_LIMIT = 50 * 1024 * 1024;

function unzipBounded(data: Buffer, wanted: (name: string) => boolean) {
  let total = 0;
  return unzipSync(new Uint8Array(data), {
    filter: (f) => {
      if (!wanted(f.name)) return false;
      total += f.originalSize;
      // Zip bomb guard: refuse archives whose wanted entries expand beyond the limit.
      if (total > ZIP_LIMIT) throw new Error("archive expands beyond the analysis limit");
      return true;
    },
  });
}

/** Sheets of an .xlsx: names, dimensions and the first rows, read from the OOXML without executing anything. */
export function readXlsx(data: Buffer, maxRows = 20) {
  const files = unzipBounded(
    data,
    (n) =>
      n === "xl/workbook.xml" ||
      n === "xl/sharedStrings.xml" ||
      /^xl\/worksheets\/sheet\d+\.xml$/.test(n) ||
      n === "xl/_rels/workbook.xml.rels",
  );
  const shared = files["xl/sharedStrings.xml"]
    ? [...strFromU8(files["xl/sharedStrings.xml"]).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
        xmlText(m[1]!),
      )
    : [];
  const workbook = files["xl/workbook.xml"] ? strFromU8(files["xl/workbook.xml"]) : "";
  const names = [...workbook.matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => xmlText(m[1]!));
  const sheets = Object.keys(files)
    .filter((n) => n.startsWith("xl/worksheets/"))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))
    .map((n, i) => {
      const xml = strFromU8(files[n]!);
      const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)];
      const preview = rows.slice(0, maxRows).map((r) =>
        [...r[1]!.matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
          const attrs = c[1]!;
          const inner = c[2] ?? "";
          const v =
            inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? xmlText(inner.match(/<is>([\s\S]*?)<\/is>/)?.[1] ?? "");
          return /t="s"/.test(attrs) ? (shared[Number(v)] ?? "") : xmlText(v);
        }),
      );
      return {
        name: names[i] ?? `Sheet${i + 1}`,
        dimension: xml.match(/<dimension ref="([^"]+)"/)?.[1] ?? null,
        rowCount: rows.length,
        preview,
      };
    });
  return { sheets };
}

export function readDocxText(data: Buffer): string {
  const files = unzipBounded(data, (n) => n === "word/document.xml");
  const xml = files["word/document.xml"] ? strFromU8(files["word/document.xml"]) : "";
  return xml
    .split(/<\/w:p>/)
    .map((p) => xmlText(p.replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>/g, "\n")))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function readPdf(data: Buffer, maxChars = 20_000) {
  const { getDocumentProxy, extractText } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(data));
  const { totalPages, text } = await extractText(pdf, { mergePages: false });
  const pages = (text as string[]).map((t) => t.trim());
  return { pages: totalPages, text: pages.join("\n\n").slice(0, maxChars), pageTexts: pages };
}

/**
 * Analyses a quarantined file. Pure parsing: nothing is executed, rendered by a browser, or opened by the OS.
 */
export async function analyzeFile(
  path: string,
  filename: string,
  declaredMime: string,
  opts: AnalysisOptions = {},
): Promise<Record<string, unknown>> {
  const max = opts.maxPreviewChars ?? 4000;
  const size = statSync(path).size;
  if (size > 100 * 1024 * 1024) return { filename, sizeBytes: size, note: "file too large to analyse" };
  const data = readFileSync(path);
  const mime = sniff(data, filename);
  const base: Record<string, unknown> = {
    filename,
    extension: filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "",
    declaredMimeType: declaredMime,
    detectedMimeType: mime,
    mimeMismatch:
      declaredMime !== "application/octet-stream" &&
      declaredMime.split(";")[0] !== mime &&
      !(mime.startsWith("text/") && declaredMime.startsWith("text/")),
    sizeBytes: data.length,
    sha256: sha256(data),
  };
  try {
    switch (mime) {
      case "application/x-executable":
        return { ...base, kind: "executable", warning: "executable content; it was not opened" };
      case "application/json": {
        const text = data.toString("utf8");
        const value = JSON.parse(text);
        return {
          ...base,
          kind: "json",
          topLevel: Array.isArray(value) ? `array(${value.length})` : typeof value,
          keys:
            value && typeof value === "object" && !Array.isArray(value)
              ? Object.keys(value).slice(0, 50)
              : undefined,
          preview: text.slice(0, max),
        };
      }
      case "text/csv": {
        const rows = parseCsv(data.toString("utf8"), 100_000);
        const header = rows[0] ?? [];
        const widths = new Set(rows.filter((r) => r.length > 1 || r[0] !== "").map((r) => r.length));
        return {
          ...base,
          kind: "csv",
          columns: header,
          rowCount: Math.max(0, rows.filter((r) => r.length > 1 || r[0] !== "").length - 1),
          consistentColumns: widths.size <= 1,
          preview: rows.slice(0, opts.maxRows ?? 10),
        };
      }
      case "application/pdf": {
        const pdf = await readPdf(data, max);
        return { ...base, kind: "pdf", pages: pdf.pages, text: pdf.text };
      }
      case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
        return { ...base, kind: "spreadsheet", ...readXlsx(data, opts.maxRows ?? 10) };
      case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        return { ...base, kind: "document", text: readDocxText(data).slice(0, max) };
      case "image/png": {
        const width = data.readUInt32BE(16);
        const height = data.readUInt32BE(20);
        return { ...base, kind: "image", width, height };
      }
      default:
        if (mime.startsWith("text/")) {
          const text = data.toString("utf8");
          return {
            ...base,
            kind: "text",
            lineCount: text.split(/\r?\n/).length,
            preview: text.slice(0, max),
          };
        }
        return { ...base, kind: "binary" };
    }
  } catch (error) {
    return { ...base, kind: "unparseable", error: (error as Error).message };
  }
}
