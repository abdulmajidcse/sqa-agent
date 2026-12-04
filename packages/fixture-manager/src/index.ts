import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { FixtureHandle, FixtureResolver } from "@sqa/agent-core";
import { sniff } from "@sqa/file-analysis";
import { newId, sha256 } from "@sqa/shared";
import type { FixtureRepository, FixtureRow } from "@sqa/storage";

/** Small, generated, harmless files every project can use. */
export const BUILTIN_FIXTURES: {
  id: string;
  name: string;
  mimeType: string;
  purpose: string;
  content: () => Buffer;
}[] = [
  {
    id: "fx-builtin-csv",
    name: "sample-data.csv",
    mimeType: "text/csv",
    purpose: "Small CSV for import/attachment fields",
    content: () => Buffer.from("sku,qty,price\nQA-SKU-1,2,9.99\nQA-SKU-2,1,24.50\n"),
  },
  {
    id: "fx-builtin-txt",
    name: "sample-note.txt",
    mimeType: "text/plain",
    purpose: "Plain text attachment",
    content: () => Buffer.from("Automated QA test attachment. Safe to delete.\n"),
  },
  {
    id: "fx-builtin-png",
    name: "sample-image.png",
    mimeType: "image/png",
    purpose: "1x1 PNG for image upload fields",
    content: () =>
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
  },
  {
    id: "fx-builtin-pdf",
    name: "sample-document.pdf",
    mimeType: "application/pdf",
    purpose: "One-page PDF for document upload fields",
    content: () => minimalPdf("SQA Agent test document"),
  },
];

export interface FileScanner {
  /** Returns a reason when the file must be refused. */
  scan(path: string): Promise<{ clean: boolean; reason?: string }>;
}

/** Default scanner: refuses executables and archives by content. A real AV engine can implement FileScanner. */
export const contentScanner: FileScanner = {
  async scan(path) {
    const mime = sniff(readFileSync(path), basename(path));
    if (mime === "application/x-executable") return { clean: false, reason: "executable content" };
    return { clean: true };
  },
};

const ALLOWED_USER_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "text/csv",
  "text/plain",
  "text/markdown",
  "application/json",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
const MAX_USER_FILE = 25 * 1024 * 1024;

export interface UserFilePicker {
  /** Shows the destination and purpose and lets the user choose a file. Returns its path or null. */
  pick(request: { purpose: string; accept: string; destination: string }): Promise<string | null>;
}

/** Validates a user-chosen file: size, extension vs real type, scanner. */
export async function validateUserFile(path: string, scanner: FileScanner = contentScanner) {
  if (!existsSync(path)) return { ok: false as const, reason: "file not found" };
  const size = statSync(path).size;
  if (size === 0) return { ok: false as const, reason: "file is empty" };
  if (size > MAX_USER_FILE)
    return { ok: false as const, reason: `file is larger than ${MAX_USER_FILE / 1024 / 1024} MB` };
  const data = readFileSync(path);
  const mime = sniff(data, basename(path));
  if (!ALLOWED_USER_TYPES.has(mime))
    return { ok: false as const, reason: `file type ${mime} is not allowed for uploads` };
  const ext = extname(path).toLowerCase();
  const expected: Record<string, string[]> = {
    ".pdf": ["application/pdf"],
    ".png": ["image/png"],
    ".jpg": ["image/jpeg"],
    ".jpeg": ["image/jpeg"],
    ".csv": ["text/csv", "text/plain"],
    ".txt": ["text/plain"],
    ".json": ["application/json"],
    ".xlsx": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ".md": ["text/markdown", "text/plain"],
  };
  if (expected[ext] && !expected[ext]!.includes(mime))
    return { ok: false as const, reason: `extension ${ext} does not match the content (${mime})` };
  const scan = await scanner.scan(path);
  if (!scan.clean) return { ok: false as const, reason: `refused by scanner: ${scan.reason}` };
  return { ok: true as const, mime, size, sha256: sha256(data) };
}

function toHandle(r: FixtureRow): FixtureHandle {
  return {
    id: r.id,
    name: r.displayName,
    mimeType: r.mimeType,
    sizeBytes: r.sizeBytes,
    sha256: r.sha256,
    purpose: r.purpose,
    allowedEnvironments: r.allowedEnvironments,
    allowedDomains: r.allowedDomains,
    requiresConfirmation: r.requiresConfirmation,
  };
}

/**
 * Fixture store for one run. Library files live in `libraryDir`; every upload uses a copy staged into the run's
 * sandbox, which is removed at the end of the run.
 */
export class FixtureManager implements FixtureResolver {
  private readonly staged: string[] = [];

  constructor(
    private readonly repo: FixtureRepository,
    private readonly opts: {
      projectId: string;
      libraryDir: string;
      sandboxDir: string;
      environmentKind: string;
      destinationHost: () => string;
      picker?: UserFilePicker;
      scanner?: FileScanner;
    },
  ) {
    mkdirSync(opts.libraryDir, { recursive: true });
    mkdirSync(opts.sandboxDir, { recursive: true });
  }

  /** Writes built-in fixtures into the library once. */
  static async ensureBuiltins(repo: FixtureRepository, libraryDir: string) {
    mkdirSync(libraryDir, { recursive: true });
    for (const b of BUILTIN_FIXTURES) {
      const path = join(libraryDir, `${b.id}${extname(b.name)}`);
      const data = b.content();
      if (!existsSync(path)) writeFileSync(path, data);
      await repo.upsert({
        id: b.id,
        projectId: null,
        source: "builtin",
        displayName: b.name,
        mimeType: b.mimeType,
        sizeBytes: data.length,
        sha256: sha256(data),
        purpose: b.purpose,
        storagePath: path,
        allowedEnvironments: [],
        allowedDomains: [],
        expiresAt: null,
        requiresConfirmation: false,
      });
    }
  }

  /** Adds a project fixture from a file the user chose in settings. */
  async addProjectFixture(
    sourcePath: string,
    meta: { purpose: string; allowedEnvironments?: string[]; allowedDomains?: string[] },
  ) {
    const v = await validateUserFile(sourcePath, this.opts.scanner);
    if (!v.ok) throw new Error(v.reason);
    const id = newId("fx");
    const dest = join(this.opts.libraryDir, `${id}${extname(sourcePath).toLowerCase()}`);
    copyFileSync(sourcePath, dest);
    await this.repo.upsert({
      id,
      projectId: this.opts.projectId,
      source: "project",
      displayName: basename(sourcePath),
      mimeType: v.mime,
      sizeBytes: v.size,
      sha256: v.sha256,
      purpose: meta.purpose,
      storagePath: dest,
      allowedEnvironments: meta.allowedEnvironments ?? [],
      allowedDomains: meta.allowedDomains ?? [],
      expiresAt: null,
      requiresConfirmation: false,
    });
    return id;
  }

  async list(): Promise<FixtureHandle[]> {
    const now = Date.now();
    return (await this.repo.list(this.opts.projectId))
      .filter((r) => !r.expiresAt || Date.parse(r.expiresAt) > now)
      .map(toHandle);
  }

  async stage(fixtureId: string) {
    const row = await this.repo.get(fixtureId);
    if (!row || (row.projectId && row.projectId !== this.opts.projectId))
      throw new Error("unknown fixture id");
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) throw new Error("fixture expired");
    const dest = join(this.opts.sandboxDir, `${newId("stg")}-${basename(row.displayName)}`);
    copyFileSync(row.storagePath, dest);
    this.staged.push(dest);
    return { path: dest, fixture: toHandle(row) };
  }

  async requestUserFile(purpose: string, accept: string) {
    if (!this.opts.picker) return null;
    const path = await this.opts.picker.pick({ purpose, accept, destination: this.opts.destinationHost() });
    if (!path) return null;
    const v = await validateUserFile(path, this.opts.scanner);
    if (!v.ok) throw new Error(`file refused: ${v.reason}`);
    const id = newId("fx");
    const dest = join(this.opts.sandboxDir, `${id}${extname(path).toLowerCase()}`);
    copyFileSync(path, dest);
    this.staged.push(dest);
    // Real files are scoped to this run: valid for an hour, this environment and the current host only.
    await this.repo.upsert({
      id,
      projectId: this.opts.projectId,
      source: "user_real_file",
      displayName: basename(path),
      mimeType: v.mime,
      sizeBytes: v.size,
      sha256: v.sha256,
      purpose,
      storagePath: dest,
      allowedEnvironments: [this.opts.environmentKind],
      allowedDomains: [this.opts.destinationHost()],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      requiresConfirmation: true,
    });
    return toHandle((await this.repo.get(id))!);
  }

  async cleanup() {
    const removed = [...this.staged];
    for (const p of this.staged.splice(0)) rmSync(p, { force: true });
    return removed;
  }
}

export function minimalPdf(text: string) {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 12 Tf 20 100 Td (${text.replace(/[()\\]/g, "")}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
