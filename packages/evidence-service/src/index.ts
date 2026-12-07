import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, normalize, relative, sep } from "node:path";
import { newId, type Redactor, sha256 } from "@sqa/shared";
import type { RunDataRepository } from "@sqa/storage";

export const EVIDENCE_TYPES = [
  "screenshot",
  "video",
  "trace",
  "console_log",
  "page_error",
  "network_failure",
  "network_summary",
  "api_response",
  "file_metadata",
  "download_analysis",
  "assertion",
  "approval",
  "user_intervention",
  "accessibility",
  "performance",
  "visual_diff",
  "page_state",
] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

export interface EvidenceRef {
  id: string;
  uri: string;
  type: EvidenceType;
  title: string;
  contentHash: string;
}

export interface CaptureContext {
  caseId?: string | null;
  stepId?: string | null;
}

/**
 * Writes evidence for one run. Text and JSON evidence is redacted with the run's redactor before it is hashed and
 * stored; screenshots are masked at capture time by the browser runtime and recorded as such.
 */
export class EvidenceService {
  readonly dir: string;

  constructor(
    rootDir: string,
    private readonly runId: string,
    private readonly repo: RunDataRepository,
    private readonly redactor: Redactor,
  ) {
    this.dir = join(rootDir, runId);
    mkdirSync(this.dir, { recursive: true });
  }

  static uri(runId: string, id: string) {
    return `evidence://${runId}/${id}`;
  }

  private async record(
    type: EvidenceType,
    title: string,
    ctx: CaptureContext,
    content: { file?: { data: Buffer; ext: string; mimeType: string }; inline?: unknown },
    redaction: string,
    source: string,
  ): Promise<EvidenceRef> {
    const id = newId("ev");
    let storagePath: string | null = null;
    let hash: string;
    if (content.file) {
      storagePath = `${id}.${content.file.ext}`;
      writeFileSync(join(this.dir, storagePath), content.file.data);
      hash = sha256(content.file.data);
    } else {
      hash = sha256(JSON.stringify(content.inline ?? null));
    }
    await this.repo.insertEvidence({
      id,
      runId: this.runId,
      caseId: ctx.caseId ?? null,
      stepId: ctx.stepId ?? null,
      type,
      source,
      title: this.redactor.text(title),
      redaction,
      contentHash: hash,
      storagePath,
      mimeType: content.file?.mimeType ?? "application/json",
      inline: content.inline ?? null,
    });
    return { id, uri: EvidenceService.uri(this.runId, id), type, title, contentHash: hash };
  }

  screenshot(png: Buffer, title: string, ctx: CaptureContext, maskedFields: number) {
    return this.record(
      "screenshot",
      title,
      ctx,
      { file: { data: png, ext: "png", mimeType: "image/png" } },
      maskedFields > 0 ? `sensitive_fields_masked:${maskedFields}` : "no_sensitive_fields_detected",
      "browser",
    );
  }

  /** A PNG produced by the runtime from masked screenshots (e.g. a visual diff). */
  image(type: EvidenceType, png: Buffer, title: string, ctx: CaptureContext, redaction: string) {
    return this.record(
      type,
      title,
      ctx,
      { file: { data: png, ext: "png", mimeType: "image/png" } },
      redaction,
      "runtime",
    );
  }

  /** JSON evidence. Redacted before hashing so the hash matches what is stored. */
  json(type: EvidenceType, title: string, value: unknown, ctx: CaptureContext, source = "runtime") {
    const redacted = this.redactor.value(value);
    const changed = JSON.stringify(redacted) !== JSON.stringify(value);
    return this.record(
      type,
      title,
      ctx,
      { inline: redacted },
      changed ? "redacted" : "checked_clean",
      source,
    );
  }

  /** Large text evidence (logs) stored as a file. */
  text(type: EvidenceType, title: string, text: string, ctx: CaptureContext, source = "runtime") {
    const redacted = this.redactor.text(text);
    return this.record(
      type,
      title,
      ctx,
      { file: { data: Buffer.from(redacted), ext: "txt", mimeType: "text/plain" } },
      redacted === text ? "checked_clean" : "redacted",
      source,
    );
  }

  /** Resolves an evidence file path, refusing anything outside the run directory. */
  resolveFile(storagePath: string): string {
    const full = normalize(join(this.dir, storagePath));
    const rel = relative(this.dir, full);
    if (rel.startsWith("..") || rel.includes(`..${sep}`))
      throw new Error("evidence path escapes the run directory");
    return full;
  }

  read(storagePath: string): Buffer {
    return readFileSync(this.resolveFile(storagePath));
  }
}

export * from "./visual";
