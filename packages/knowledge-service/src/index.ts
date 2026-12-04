import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { KnowledgeHit, KnowledgeRetriever } from "@sqa/agent-core";
import { parseCsv, readDocxText, readPdf, readXlsx, sniff } from "@sqa/file-analysis";
import { newId, type Redactor, sha256 } from "@sqa/shared";
import type { KnowledgeRepository } from "@sqa/storage";

export interface ExtractedSection {
  heading: string;
  content: string;
}

const MAX_SECTION = 2400;

/** Splits text into heading-led sections; long sections are cut at paragraph boundaries. */
export function splitSections(text: string, fallbackTitle: string): ExtractedSection[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const sections: ExtractedSection[] = [];
  let heading = fallbackTitle;
  let buf: string[] = [];
  const flush = () => {
    const content = buf.join("\n").trim();
    buf = [];
    if (!content) return;
    const paras = content.split(/\n{2,}/);
    let chunk = "";
    let part = 1;
    for (const p of paras) {
      if (chunk && chunk.length + p.length > MAX_SECTION) {
        sections.push({ heading: part === 1 ? heading : `${heading} (part ${part})`, content: chunk.trim() });
        chunk = "";
        part++;
      }
      chunk += `${p}\n\n`;
    }
    if (chunk.trim())
      sections.push({ heading: part === 1 ? heading : `${heading} (part ${part})`, content: chunk.trim() });
  };
  for (const line of lines) {
    const md = line.match(/^(#{1,4})\s+(.+)$/);
    const numbered = line.match(/^((?:\d+\.)+\d*)\s+([A-Z].{2,80})$/);
    if (md || numbered) {
      flush();
      heading = (md ? md[2]! : `${numbered![1]} ${numbered![2]}`).trim();
    } else buf.push(line);
  }
  flush();
  return sections;
}

export async function extractDocument(
  path: string,
  filename = basename(path),
): Promise<{ mimeType: string; text: string }> {
  const data = readFileSync(path);
  if (data.length > 30 * 1024 * 1024) throw new Error("document is larger than 30 MB");
  const mime = sniff(data, filename);
  switch (mime) {
    case "application/pdf": {
      const pdf = await readPdf(data, 2_000_000);
      return { mimeType: mime, text: pdf.pageTexts.map((t, i) => `## Page ${i + 1}\n${t}`).join("\n\n") };
    }
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return { mimeType: mime, text: readDocxText(data) };
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return {
        mimeType: mime,
        text: readXlsx(data, 500)
          .sheets.map((s) => `## ${s.name}\n${s.preview.map((r) => r.join(" | ")).join("\n")}`)
          .join("\n\n"),
      };
    case "text/csv": {
      const rows = parseCsv(data.toString("utf8"), 5000);
      const header = rows[0] ?? [];
      return {
        mimeType: mime,
        text: rows
          .slice(1)
          .map((r, i) => `## Row ${i + 1}\n${header.map((h, j) => `${h}: ${r[j] ?? ""}`).join("\n")}`)
          .join("\n\n"),
      };
    }
    case "application/json":
      return { mimeType: mime, text: JSON.stringify(JSON.parse(data.toString("utf8")), null, 2) };
    default:
      if (mime.startsWith("text/")) return { mimeType: mime, text: data.toString("utf8") };
      if (mime.startsWith("image/"))
        throw new Error("images cannot be indexed as text yet; describe the screenshot in a text document");
      throw new Error(`unsupported document type ${mime}`);
  }
}

const STOP = new Set(
  "a an and are as at be by for from has have in is it its of on or that the this to was were will with not no can must should may shall when then than also into".split(
    " ",
  ),
);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^-+|-+$/g, ""))
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map((t) => (t.length > 4 ? t.replace(/(ing|ed|es|s)$/, "") : t));
}

/** Retrieval behind an interface so an embedding/vector index can replace BM25 without touching callers. */
export interface RetrievalIndex {
  search(query: string, limit: number): { id: string; score: number }[];
}

export class Bm25Index implements RetrievalIndex {
  private readonly docs: { id: string; tf: Map<string, number>; len: number }[] = [];
  private readonly df = new Map<string, number>();
  private avg = 0;

  constructor(items: { id: string; text: string }[]) {
    for (const it of items) {
      const tokens = tokenize(it.text);
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      this.docs.push({ id: it.id, tf, len: tokens.length });
    }
    this.avg = this.docs.reduce((n, d) => n + d.len, 0) / Math.max(1, this.docs.length);
  }

  search(query: string, limit: number) {
    const q = [...new Set(tokenize(query))];
    const N = this.docs.length;
    const k1 = 1.4;
    const b = 0.75;
    return this.docs
      .map((d) => {
        let score = 0;
        for (const t of q) {
          const f = d.tf.get(t);
          if (!f) continue;
          const idf = Math.log(1 + (N - (this.df.get(t) ?? 0) + 0.5) / ((this.df.get(t) ?? 0) + 0.5));
          score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / this.avg)));
        }
        return { id: d.id, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

export class KnowledgeService {
  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly redactor: Redactor,
  ) {}

  /**
   * Ingests a document as a new version. Earlier versions of the same title are marked superseded once the new one
   * is approved. Documents start as "draft" unless `approve` is set; retrieval only uses approved ones.
   */
  async ingest(
    projectId: string,
    path: string,
    meta: {
      title?: string;
      approve?: boolean;
      environment?: string | null;
      effectiveDate?: string | null;
      source?: string;
    } = {},
  ) {
    const { mimeType, text } = await extractDocument(path);
    const title = meta.title ?? basename(path);
    const clean = this.redactor.text(text);
    const sections = splitSections(clean, title);
    if (sections.length === 0) throw new Error("no text could be extracted from the document");
    const previous = await this.repo.latestVersion(projectId, title);
    const id = newId("kd");
    await this.repo.addDocument(
      {
        id,
        projectId,
        title,
        source: meta.source ?? basename(path),
        mimeType,
        version: (previous?.version ?? 0) + 1,
        approvalStatus: meta.approve ? "approved" : "draft",
        environment: meta.environment ?? null,
        effectiveDate: meta.effectiveDate ?? null,
        supersededBy: null,
        sha256: sha256(readFileSync(path)),
      },
      sections.map((s, i) => ({ ordinal: i + 1, heading: s.heading, content: s.content })),
    );
    if (meta.approve && previous && !previous.supersededBy) await this.repo.markSuperseded(previous.id, id);
    return { id, version: (previous?.version ?? 0) + 1, sections: sections.length };
  }

  async approve(projectId: string, documentId: string) {
    await this.repo.setApproval(documentId, "approved");
    const docs = await this.repo.documents(projectId);
    const doc = docs.find((d) => d.id === documentId)!;
    for (const d of docs)
      if (d.title === doc.title && d.id !== doc.id && d.version < doc.version && !d.supersededBy)
        await this.repo.markSuperseded(d.id, doc.id);
  }

  retriever(projectId: string, environmentKind?: string): KnowledgeRetriever {
    let cache:
      | Promise<{ index: Bm25Index; rows: Awaited<ReturnType<KnowledgeRepository["activeSections"]>> }>
      | undefined;
    const load = () =>
      (cache ??= this.repo.activeSections(projectId).then((rows) => {
        const usable = rows.filter(
          (r) => !r.document.environment || !environmentKind || r.document.environment === environmentKind,
        );
        return {
          rows: usable,
          index: new Bm25Index(
            usable.map((r) => ({
              id: r.section.id,
              text: `${r.document.title} ${r.section.heading} ${r.section.content}`,
            })),
          ),
        };
      }));
    return {
      search: async (query, limit): Promise<KnowledgeHit[]> => {
        const { index, rows } = await load();
        const byId = new Map(rows.map((r) => [r.section.id, r]));
        return index.search(query, limit).map((h) => {
          const r = byId.get(h.id)!;
          return {
            ref: `${r.document.id}#${r.section.ordinal}`,
            documentId: r.document.id,
            title: `${r.document.title} v${r.document.version}`,
            heading: r.section.heading,
            excerpt: r.section.content.slice(0, 400),
            score: Math.round(h.score * 100) / 100,
          };
        });
      },
      section: async (ref) => {
        const { rows } = await load();
        const [docId, ord] = ref.split("#");
        const r = rows.find((x) => x.document.id === docId && String(x.section.ordinal) === ord);
        return r
          ? {
              ref,
              title: `${r.document.title} v${r.document.version}`,
              heading: r.section.heading,
              content: r.section.content,
            }
          : null;
      },
    };
  }
}
