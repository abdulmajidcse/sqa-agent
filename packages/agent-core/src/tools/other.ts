import { readFileSync, rmSync } from "node:fs";
import { newId, sha256 } from "@sqa/shared";
import { type AnyTool, defineTool } from "@sqa/tool-registry";
import { z } from "zod";
import type { ToolContext } from "../context";
import { ReportTitle, recordTitle, refuseUnfinished } from "./testing";

function base(name: string, description: string, category: "evidence" | "file" | "control" | "knowledge") {
  return {
    name,
    description,
    category,
    environments: "all" as const,
    enabledByDefault: true,
    audit: { category, recordsArguments: true },
  };
}

const Entries = z.object({ evidenceId: z.string(), entries: z.array(z.record(z.string(), z.unknown())) });

function caseStart(ctx: ToolContext) {
  const id = ctx.step.caseId;
  const c = id ? ctx.plan.cases.get(id) : undefined;
  return c?.startedAt ? Date.parse(c.startedAt) : 0;
}

/**
 * Evidence without a screenshot: the page's address, title, headings and visible text, redacted. Used when the run has
 * screenshots off, which skips image capture, masking and PNG files.
 */
export async function pageState(ctx: ToolContext, title: string) {
  const o = await ctx.browser.active.observe({ maxElements: 1, maxTextLines: 60 });
  return ctx.evidence.json(
    "page_state",
    title,
    { url: o.url, title: o.title, headings: o.headings, visibleText: o.visibleText, dialogs: o.dialogs },
    { caseId: ctx.step.caseId, stepId: ctx.step.id },
    "browser",
  );
}

export const evidenceTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "evidence_capture",
      "Capture a masked screenshot of the current page as evidence for the current case.",
      "evidence",
    ),
    input: z.object({ title: z.string().max(200).default("Evidence") }).strict(),
    output: z.object({ evidenceId: z.string(), reference: z.string(), redaction: z.string() }),
    risk: "read",
    approval: "never",
    mutating: false,
    handler: async ({ title }: { title: string }, ctx) => {
      if (!ctx.screenshots) {
        const ev = await pageState(ctx, title);
        return { evidenceId: ev.id, reference: ev.uri, redaction: "text record (screenshots are off)" };
      }
      const shot = await ctx.browser.active.screenshot();
      const ev = await ctx.evidence.screenshot(
        shot.png,
        title,
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        shot.maskedFields,
      );
      return {
        evidenceId: ev.id,
        reference: ev.uri,
        redaction: shot.maskedFields ? `${shot.maskedFields} sensitive field(s) masked` : "none needed",
      };
    },
  }),
  defineTool({
    ...base(
      "evidence_console",
      "Record console errors and warnings since the current case started (or the whole run with scope 'run').",
      "evidence",
    ),
    input: z.object({ scope: z.enum(["case", "run"]).default("case") }).strict(),
    output: Entries,
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ scope }: { scope: "case" | "run" }, ctx) => {
      const since = scope === "case" ? caseStart(ctx) : 0;
      const entries = ctx.browser.active.console
        .filter((c) => Date.parse(c.at) >= since)
        .map((c) => ({ level: c.level, text: c.text, url: c.url, at: c.at }));
      const ev = await ctx.evidence.json(
        "console_log",
        `Console (${entries.length})`,
        { entries },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "browser",
      );
      return { evidenceId: ev.id, entries: ctx.redactor.value(entries) };
    },
  }),
  defineTool({
    ...base(
      "evidence_page_errors",
      "Record uncaught page exceptions since the current case started.",
      "evidence",
    ),
    input: z.object({ scope: z.enum(["case", "run"]).default("case") }).strict(),
    output: Entries,
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ scope }: { scope: "case" | "run" }, ctx) => {
      const since = scope === "case" ? caseStart(ctx) : 0;
      const entries = ctx.browser.active.pageErrors
        .filter((c) => Date.parse(c.at) >= since)
        .map((c) => ({ text: c.text, url: c.url, at: c.at }));
      const ev = await ctx.evidence.json(
        "page_error",
        `Page errors (${entries.length})`,
        { entries },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "browser",
      );
      return { evidenceId: ev.id, entries: ctx.redactor.value(entries) };
    },
  }),
  defineTool({
    ...base(
      "evidence_failed_requests",
      "Record failed network requests (HTTP 4xx/5xx and transport errors) since the current case started.",
      "evidence",
    ),
    input: z.object({ scope: z.enum(["case", "run"]).default("case") }).strict(),
    output: Entries,
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ scope }: { scope: "case" | "run" }, ctx) => {
      const since = scope === "case" ? caseStart(ctx) : 0;
      const entries = ctx.browser.active
        .failedRequests()
        .filter((n) => Date.parse(n.at) >= since)
        .map((n) => ({
          method: n.method,
          url: n.url,
          status: n.status,
          error: n.error,
          resourceType: n.resourceType,
          at: n.at,
        }));
      const ev = await ctx.evidence.json(
        "network_failure",
        `Failed requests (${entries.length})`,
        { entries },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "browser",
      );
      return { evidenceId: ev.id, entries: ctx.redactor.value(entries) };
    },
  }),
  defineTool({
    ...base(
      "evidence_network_summary",
      "Summarize network activity since the case started: counts by status, slowest and largest requests, blocked requests.",
      "evidence",
    ),
    input: z.object({ scope: z.enum(["case", "run"]).default("case") }).strict(),
    output: z.object({ evidenceId: z.string(), summary: z.record(z.string(), z.unknown()) }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ scope }: { scope: "case" | "run" }, ctx) => {
      const since = scope === "case" ? caseStart(ctx) : 0;
      const net = ctx.browser.active.network.filter((n) => Date.parse(n.at) >= since);
      const byStatus: Record<string, number> = {};
      for (const n of net) {
        const k = n.blockedReason
          ? "blocked"
          : n.error
            ? "error"
            : n.status
              ? `${Math.floor(n.status / 100)}xx`
              : "pending";
        byStatus[k] = (byStatus[k] ?? 0) + 1;
      }
      const summary = {
        total: net.length,
        byStatus,
        slowest: [...net]
          .filter((n) => n.durationMs !== undefined)
          .sort((a, b) => b.durationMs! - a.durationMs!)
          .slice(0, 5)
          .map((n) => ({ url: n.url, ms: n.durationMs })),
        largest: [...net]
          .filter((n) => n.encodedBytes)
          .sort((a, b) => b.encodedBytes! - a.encodedBytes!)
          .slice(0, 5)
          .map((n) => ({ url: n.url, bytes: n.encodedBytes })),
        blocked: net
          .filter((n) => n.blockedReason)
          .map((n) => ({ method: n.method, url: n.url, reason: n.blockedReason })),
      };
      const ev = await ctx.evidence.json(
        "network_summary",
        "Network summary",
        summary,
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "browser",
      );
      return { evidenceId: ev.id, summary: ctx.redactor.value(summary) };
    },
  }),
  defineTool({
    ...base(
      "evidence_trace_reference",
      "Record a timeline reference (step range and URLs) for the current case, linking to the run's action log.",
      "evidence",
    ),
    input: z.object({ note: z.string().max(500).optional() }).strict(),
    output: z.object({ evidenceId: z.string() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ note }: { note?: string }, ctx) => {
      const ev = await ctx.evidence.json(
        "trace",
        "Action timeline reference",
        {
          runId: ctx.runId,
          caseId: ctx.step.caseId,
          uptoStep: ctx.step.seq,
          url: ctx.browser.active.url,
          note,
        },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
      );
      return { evidenceId: ev.id };
    },
  }),
];

export const fileTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "file_list_fixtures",
      "List test files available for upload in this environment, by opaque fixture id.",
      "file",
    ),
    input: z.object({}).strict(),
    output: z.object({
      fixtures: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          mimeType: z.string(),
          sizeBytes: z.number(),
          purpose: z.string(),
        }),
      ),
    }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async (_: Record<string, never>, ctx) => {
      const all = await ctx.fixtures.list();
      const usable = all.filter(
        (f) =>
          f.allowedEnvironments.length === 0 || f.allowedEnvironments.includes(ctx.environment.effectiveKind),
      );
      return {
        fixtures: usable.map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          purpose: f.purpose,
        })),
      };
    },
  }),
  defineTool({
    ...base(
      "file_request_user_file",
      "Ask the user to choose a real file from their computer for an upload. The agent pauses; the result is an opaque fixture id.",
      "file",
    ),
    input: z
      .object({ purpose: z.string().min(3).max(300), accept: z.string().max(200).default("") })
      .strict(),
    output: z.object({ fixtureId: z.string().nullable(), name: z.string().nullable() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ purpose, accept }: { purpose: string; accept: string }, ctx) => {
      const f = await ctx.fixtures.requestUserFile(purpose, accept);
      return { fixtureId: f?.id ?? null, name: f?.name ?? null };
    },
  }),
  defineTool({
    ...base(
      "file_use_fixture",
      "Check that a fixture can be used here (environment, domain) without uploading it.",
      "file",
    ),
    input: z.object({ fixtureId: z.string() }).strict(),
    output: z.object({ usable: z.boolean(), reason: z.string() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ fixtureId }: { fixtureId: string }, ctx) => {
      const f = (await ctx.fixtures.list()).find((x) => x.id === fixtureId);
      if (!f) return { usable: false, reason: "unknown fixture" };
      return fixtureAllowed(f, ctx);
    },
  }),
  defineTool({
    ...base(
      "file_upload",
      "Upload a fixture into a file input (visible or hidden) or the control that opens a file chooser.",
      "file",
    ),
    input: z
      .object({
        elementId: z.string().regex(/^e\d+$/),
        fixtureId: z.string(),
        targetName: z.string().max(200).optional(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true), fixture: z.string(), sha256: z.string(), url: z.string() }),
    risk: "upload",
    approval: "policy",
    mutating: true,
    handler: async ({ elementId, fixtureId }: { elementId: string; fixtureId: string }, ctx) => {
      const listed = (await ctx.fixtures.list()).find((x) => x.id === fixtureId);
      if (!listed) throw new Error("unknown fixture id");
      const allowed = fixtureAllowed(listed, ctx);
      if (!allowed.usable) throw new Error(`fixture not allowed: ${allowed.reason}`);
      const { path, fixture } = await ctx.fixtures.stage(fixtureId);
      const hash = sha256(readFileSync(path));
      if (hash !== fixture.sha256)
        throw new Error("fixture content changed since it was registered; refusing to upload");
      const tab = ctx.browser.forAgent();
      const info = await tab.fileInputInfo(elementId);
      if (info?.accept && !acceptMatches(info.accept, fixture.name, fixture.mimeType))
        throw new Error(`the file input accepts "${info.accept}", which does not match ${fixture.mimeType}`);
      await tab.setFiles(elementId, [path]);
      await ctx.evidence.json(
        "file_metadata",
        `Uploaded ${fixture.name}`,
        {
          fixtureId,
          name: fixture.name,
          mimeType: fixture.mimeType,
          sizeBytes: fixture.sizeBytes,
          sha256: hash,
        },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "file",
      );
      return { ok: true as const, fixture: fixture.name, sha256: hash, url: tab.url };
    },
  }),
  defineTool({
    ...base(
      "file_wait_for_download",
      "Click a download control and wait for the file. The file is quarantined; it is never opened or executed.",
      "file",
    ),
    input: z
      .object({
        elementId: z.string().regex(/^e\d+$/),
        targetName: z.string().max(200).optional(),
        timeoutMs: z.number().int().min(1000).max(60_000).default(15_000),
      })
      .strict(),
    output: z.object({
      downloadId: z.string(),
      filename: z.string(),
      sizeBytes: z.number(),
      sha256: z.string(),
      mimeType: z.string(),
    }),
    risk: "download",
    approval: "policy",
    mutating: false,
    handler: async ({ elementId, timeoutMs }: { elementId: string; timeoutMs: number }, ctx) => {
      const tab = ctx.browser.forAgent();
      const d = await ctx.browser.waitForDownload(() => tab.click(elementId), timeoutMs);
      if (d.state !== "completed") throw new Error(`download ${d.state}`);
      const data = readFileSync(d.path);
      const hash = sha256(data);
      const mimeType = sniffMime(data, d.suggestedFilename);
      await ctx.repos.runData.insertDownload({
        id: d.id,
        runId: ctx.runId,
        caseId: ctx.step.caseId,
        filename: d.suggestedFilename,
        mimeType,
        sizeBytes: data.length,
        sha256: hash,
        quarantinePath: d.path,
        sourceUrl: d.url,
        state: "quarantined",
        analysis: null,
      });
      await ctx.evidence.json(
        "file_metadata",
        `Downloaded ${d.suggestedFilename}`,
        { filename: d.suggestedFilename, sizeBytes: data.length, sha256: hash, mimeType, sourceUrl: d.url },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "download",
      );
      await ctx.emit("download", { id: d.id, filename: d.suggestedFilename, sizeBytes: data.length });
      return {
        downloadId: d.id,
        filename: d.suggestedFilename,
        sizeBytes: data.length,
        sha256: hash,
        mimeType,
      };
    },
  }),
  defineTool({
    ...base(
      "file_inspect_download",
      "Analyse a quarantined download: type, size, hash and a redacted preview of its structure (text, JSON, CSV, PDF text, spreadsheet sheets).",
      "file",
    ),
    input: z.object({ downloadId: z.string() }).strict(),
    output: z.object({ evidenceId: z.string(), analysis: z.record(z.string(), z.unknown()) }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ downloadId }: { downloadId: string }, ctx) => {
      const d = await ctx.repos.runData.getDownload(downloadId);
      if (!d) throw new Error("unknown download");
      const analysis = ctx.redactor.value(
        await ctx.downloads.analyze(d.quarantinePath, d.filename, d.mimeType),
      );
      await ctx.repos.runData.updateDownload(d.id, { analysis });
      const ev = await ctx.evidence.json(
        "download_analysis",
        `Analysis of ${d.filename}`,
        analysis,
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "download",
      );
      return { evidenceId: ev.id, analysis };
    },
  }),
  defineTool({
    ...base("file_delete_temporary", "Delete a quarantined download from this run's sandbox.", "file"),
    input: z.object({ downloadId: z.string() }).strict(),
    output: z.object({ deleted: z.boolean() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ downloadId }: { downloadId: string }, ctx) => {
      const d = await ctx.repos.runData.getDownload(downloadId);
      if (!d) return { deleted: false };
      rmSync(d.quarantinePath, { force: true });
      await ctx.repos.runData.updateDownload(d.id, { state: "deleted" });
      return { deleted: true };
    },
  }),
];

export function fixtureAllowed(
  f: { allowedEnvironments: string[]; allowedDomains: string[] },
  ctx: ToolContext,
) {
  if (f.allowedEnvironments.length && !f.allowedEnvironments.includes(ctx.environment.effectiveKind))
    return { usable: false, reason: `not allowed in ${ctx.environment.effectiveKind}` };
  let host = "";
  try {
    host = new URL(ctx.browser.active.url).hostname;
  } catch {}
  if (f.allowedDomains.length && !f.allowedDomains.some((d) => host === d || host.endsWith(`.${d}`)))
    return { usable: false, reason: `not allowed on ${host}` };
  return { usable: true, reason: "allowed" };
}

function acceptMatches(accept: string, name: string, mime: string) {
  const ext = name.includes(".") ? `.${name.split(".").pop()!.toLowerCase()}` : "";
  return accept
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .some((a) => a === ext || a === mime || (a.endsWith("/*") && mime.startsWith(a.slice(0, -1))));
}

/** Content sniffing so a renamed file is not trusted by its extension. */
export function sniffMime(data: Buffer, filename: string): string {
  if (data.subarray(0, 5).toString() === "%PDF-") return "application/pdf";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
  if (data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])))
    return /\.xlsx$/i.test(filename)
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : /\.docx$/i.test(filename)
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/zip";
  if (
    data.subarray(0, 2).toString() === "MZ" ||
    data.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
  )
    return "application/x-executable";
  const head = data.subarray(0, 4096);
  if (head.includes(0)) return "application/octet-stream";
  const text = head.toString("utf8").trimStart();
  if (text.startsWith("{") || text.startsWith("[")) return "application/json";
  if (/\.csv$/i.test(filename)) return "text/csv";
  return "text/plain";
}

export const controlTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "control_request_approval",
      "Ask the user to approve an action you intend to take next. Normally not needed: risky tool calls request approval automatically.",
      "control",
    ),
    input: z
      .object({
        action: z.string().min(3).max(300),
        reason: z.string().max(1000),
        expectedEffect: z.string().max(1000),
      })
      .strict(),
    output: z.object({ approved: z.boolean() }),
    risk: "none",
    approval: "always",
    mutating: false,
    handler: async () => ({ approved: true }),
  }),
  defineTool({
    ...base(
      "control_request_user_input",
      'Pause and ask the user to do something only a human can do (one-time code, CAPTCHA, manual login, a question). The user can take control of the browser. Secrets the user types are never shown to you. Use kind "credentials" when a sign-in is needed and no stored secret exists: the user enters a username and password in the app, and the result gives secretRefs to fill.',
      "control",
    ),
    input: z
      .object({
        kind: z.enum([
          "otp",
          "credentials",
          "manual_login",
          "captcha",
          "file_selection",
          "question",
          "allow_host",
          "other",
        ]),
        prompt: z.string().min(3).max(1000),
      })
      .strict(),
    output: z.object({
      completed: z.boolean(),
      note: z.string().optional(),
      /** A one-time code the user sent in chat instead of typing it, to fill by reference. */
      secretRef: z.string().optional(),
      observation: z.unknown().optional(),
    }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ kind, prompt }: { kind: string; prompt: string }, ctx) => {
      const r = await ctx.human.requestUserInput({ kind, prompt });
      await ctx.evidence.json(
        "user_intervention",
        `User intervention: ${kind}`,
        { kind, prompt, completed: r.completed, at: new Date().toISOString() },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "user",
      );
      // Fresh observation after the user hands control back; whatever they typed into sensitive fields is masked.
      const { observe } = await import("./browser");
      return {
        completed: r.completed,
        note: r.note ? ctx.redactor.text(r.note) : undefined,
        ...(r.secretRef ? { secretRef: r.secretRef } : {}),
        observation: await observe(ctx),
      };
    },
  }),
  defineTool({
    ...base("control_pause", "Pause and let the user decide when to resume.", "control"),
    input: z.object({ reason: z.string().min(3).max(500) }).strict(),
    output: z.object({ resumed: z.boolean() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ reason }: { reason: string }, ctx) => {
      const r = await ctx.human.requestUserInput({ kind: "pause", prompt: reason });
      return { resumed: r.completed };
    },
  }),
  defineTool({
    ...base(
      "control_complete",
      "End the run. Call test_finish first. The application reconciles coverage and writes the reports.",
      "control",
    ),
    input: z.object({ summary: z.string().min(3).max(4000), title: ReportTitle.optional() }).strict(),
    output: z.object({ ok: z.literal(true) }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ summary, title }: { summary: string; title?: string }, ctx) => {
      refuseUnfinished(ctx);
      await recordTitle(ctx, title);
      ctx.completeRequested = { summary: ctx.redactor.text(summary) };
      return { ok: true as const };
    },
  }),
];

export const knowledgeTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "knowledge_search",
      "Search approved project knowledge (requirements, SOPs, previous defects). Returns sections with citable refs.",
      "knowledge",
    ),
    input: z
      .object({ query: z.string().min(2).max(300), limit: z.number().int().min(1).max(10).default(5) })
      .strict(),
    output: z.object({
      hits: z.array(
        z.object({
          ref: z.string(),
          title: z.string(),
          heading: z.string(),
          excerpt: z.string(),
          score: z.number(),
        }),
      ),
    }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ query, limit }: { query: string; limit: number }, ctx) => ({
      hits: (await ctx.knowledge.search(query, limit)).map(({ documentId: _, ...h }) => h),
    }),
  }),
  defineTool({
    ...base("knowledge_get_section", "Read the full text of a knowledge section by ref.", "knowledge"),
    input: z.object({ ref: z.string().max(100) }).strict(),
    output: z.object({ ref: z.string(), title: z.string(), heading: z.string(), content: z.string() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ ref }: { ref: string }, ctx) => {
      const s = await ctx.knowledge.section(ref);
      if (!s) throw new Error(`unknown knowledge ref ${ref}`);
      return s;
    },
  }),
  defineTool({
    ...base(
      "knowledge_cite_requirement",
      "Attach a requirement ref to a case so the report cites its business source.",
      "knowledge",
    ),
    input: z.object({ caseId: z.string(), ref: z.string().max(100) }).strict(),
    output: z.object({ caseId: z.string(), requirementRefs: z.array(z.string()) }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async ({ caseId, ref }: { caseId: string; ref: string }, ctx) => {
      if (!(await ctx.knowledge.section(ref))) throw new Error(`unknown knowledge ref ${ref}`);
      const c = ctx.plan.getCase(caseId);
      if (!c.requirementRefs.includes(ref)) c.requirementRefs.push(ref);
      await ctx.persistCase(c.id);
      return { caseId, requirementRefs: c.requirementRefs };
    },
  }),
  defineTool({
    ...base(
      "memory_propose",
      "Propose a fact about the application for future runs (navigation, test data, environment quirks). It is saved unconfirmed; the user decides whether later runs see it. Never include credentials or personal data.",
      "knowledge",
    ),
    input: z
      .object({
        type: z.enum(["navigation", "test_data", "environment", "behaviour"]),
        key: z.string().min(3).max(120).describe("Short topic, e.g. 'order approval'"),
        value: z.string().min(3).max(600),
        evidenceIds: z.array(z.string().max(100)).max(10).default([]),
      })
      .strict(),
    output: z.object({ memoryId: z.string(), confirmed: z.boolean() }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async (input: { type: string; key: string; value: string; evidenceIds: string[] }, ctx) => {
      const existing = (await ctx.repos.memory.list(ctx.projectId)).filter(
        (m) => m.originRunId === ctx.runId,
      );
      if (existing.length >= MAX_PROPOSALS_PER_RUN)
        throw new Error(`at most ${MAX_PROPOSALS_PER_RUN} memory proposals per run`);
      // Same topic proposed again in this run: update the proposal rather than piling up duplicates.
      const same = existing.find((m) => m.key.toLowerCase() === input.key.toLowerCase());
      const memoryId = await ctx.repos.memory.upsert({
        id: same?.id,
        projectId: ctx.projectId,
        type: input.type,
        key: ctx.redactor.text(input.key),
        value: ctx.redactor.text(input.value),
        confirmed: false,
        originRunId: ctx.runId,
        evidenceIds: input.evidenceIds,
      });
      return { memoryId, confirmed: false };
    },
  }),
];

const MAX_PROPOSALS_PER_RUN = 10;

export { newId };
