import { ActionMode, EnvironmentKind, ScopeProfile } from "@sqa/shared";
import { z } from "zod";
import { type InvokeChannel, MAX_ATTACHMENTS, MAX_GOAL_LENGTH } from "./channels";

/** Base64 of the largest file a paste or drop may carry (30 MB, the document limit). */
const MAX_ATTACHMENT_BASE64 = Math.ceil((30 * 1024 * 1024) / 3) * 4;

export * from "./channels";

/**
 * The renderer ↔ main contract. The preload only forwards these channels; main validates every payload with the
 * schema below and checks the sender before doing anything.
 */
const Id = z.string().min(1).max(100);
const Url = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//.test(u), "http(s) only");

export const invokeSchemas = {
  "app:info": z.object({}).strict(),
  "projects:list": z.object({}).strict(),
  "projects:create": z
    .object({
      name: z.string().min(1).max(100),
      description: z.string().max(2000).optional(),
    })
    .strict(),
  "projects:update": z
    .object({
      projectId: Id,
      name: z.string().trim().min(1).max(100).optional(),
      description: z.string().max(2000).optional(),
    })
    .strict(),
  /** Deletes the project, its runs, evidence, reports, baselines and the secrets its environments reference. */
  "projects:remove": z.object({ projectId: Id }).strict(),
  "projects:environments": z.object({ projectId: Id }).strict(),
  "environments:add": z
    .object({
      projectId: Id,
      name: z.string().min(1).max(100),
      baseUrl: Url,
      kind: EnvironmentKind,
      allowedDomains: z.array(z.string().min(1).max(253)).max(50),
      /** Ref name → credential-store key. Values are set separately through secrets:set. */
      credentialRefs: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,40}$/), z.string().min(1).max(100)),
      qaRecordPrefixes: z.array(z.string().min(1).max(40)).max(10).default([]),
      actionMode: ActionMode.default("auto"),
    })
    .strict(),
  /**
   * Edits an environment. Credentials are set with `credentials` (written to the encrypted store, never returned) or
   * removed with `clearCredentials`; the database keeps only reference names.
   */
  "environments:update": z
    .object({
      projectId: Id,
      environmentId: Id,
      name: z.string().trim().min(1).max(100).optional(),
      baseUrl: Url.optional(),
      kind: EnvironmentKind.optional(),
      allowedDomains: z.array(z.string().min(1).max(253)).max(50).optional(),
      actionMode: ActionMode.optional(),
      credentials: z
        .object({ username: z.string().max(500).optional(), password: z.string().max(10_000).optional() })
        .strict()
        .optional(),
      clearCredentials: z.boolean().optional(),
    })
    .strict(),
  "providers:list": z.object({}).strict(),
  "providers:presets": z.object({}).strict(),
  "providers:save": z
    .object({
      id: Id.optional(),
      displayName: z.string().min(1).max(100),
      type: z.enum(["mock", "anthropic", "anthropic_compatible", "openai_responses", "openai_compatible"]),
      baseUrl: Url.nullable(),
      model: z.string().min(1).max(200),
      apiKeyRef: z.string().min(1).max(100).nullable(),
    })
    .strict(),
  "providers:test": z.object({ id: Id }).strict(),
  "providers:remove": z.object({ id: Id }).strict(),
  /**
   * Lists the models a provider offers. Either an existing provider (`id`) or an unsaved one (type, base URL and,
   * optionally, a key typed in the form; the key is used for this request only and never stored by this channel).
   */
  "providers:models": z
    .object({
      id: Id.optional(),
      type: z
        .enum(["mock", "anthropic", "anthropic_compatible", "openai_responses", "openai_compatible"])
        .optional(),
      baseUrl: Url.nullable().optional(),
      apiKey: z.string().max(10_000).optional(),
    })
    .strict(),
  "tools:get": z.object({ projectId: Id }).strict(),
  /** Only the opt-in tools can be enabled from the UI; disabling is allowed for any tool. */
  "tools:set": z
    .object({
      projectId: Id,
      enabled: z.array(z.enum(["api_request", "db_list_queries", "db_query"])).max(10),
      disabled: z.array(z.string().regex(/^[a-z][a-z0-9_]{2,63}$/)).max(100),
    })
    .strict(),
  "dataSources:list": z.object({ projectId: Id }).strict(),
  "dataSources:save": z
    .object({
      id: Id.optional(),
      projectId: Id,
      name: z.string().min(1).max(100),
      kind: z.literal("sqlite"),
      location: z.string().min(1).max(1000),
      maxRows: z.number().int().min(1).max(1000).default(200),
      queries: z
        .array(
          z
            .object({
              name: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/),
              description: z.string().max(500),
              sql: z.string().min(1).max(5000),
              params: z
                .array(
                  z.object({
                    name: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/),
                    type: z.enum(["string", "number"]),
                  }),
                )
                .max(20),
            })
            .strict(),
        )
        .max(50),
    })
    .strict(),
  "dataSources:remove": z.object({ id: Id }).strict(),
  "knowledge:list": z.object({ projectId: Id }).strict(),
  /** Opens the native file dialog in main; no path crosses IPC. */
  "knowledge:ingest": z
    .object({
      projectId: Id,
      title: z.string().min(1).max(200).optional(),
      environment: EnvironmentKind.nullable().optional(),
    })
    .strict(),
  "knowledge:remove": z.object({ projectId: Id, documentId: Id }).strict(),
  "knowledge:approve": z.object({ projectId: Id, documentId: Id }).strict(),
  "memory:list": z.object({ projectId: Id }).strict(),
  /** Edits or confirms a memory. Text is redacted in main before it is stored. */
  "memory:update": z
    .object({
      projectId: Id,
      memoryId: Id,
      key: z.string().trim().min(3).max(120).optional(),
      value: z.string().trim().min(3).max(600).optional(),
      confirmed: z.boolean().optional(),
    })
    .strict(),
  "memory:remove": z.object({ projectId: Id, memoryId: Id }).strict(),
  /** Visual comparisons recorded in a run, with whether each screenshot is now the baseline. */
  "visual:list": z.object({ runId: Id }).strict(),
  /** Makes a run's screenshot the project's baseline for that view. Only evidence ids cross IPC, never paths. */
  "visual:accept": z.object({ runId: Id, evidenceId: Id }).strict(),
  /** Writes a secret into the OS-encrypted store. The value is never returned to the renderer. */
  "secrets:set": z.object({ ref: z.string().min(1).max(100), value: z.string().min(1).max(10_000) }).strict(),
  "secrets:list": z.object({}).strict(),
  "runs:start": z
    .object({
      projectId: Id,
      environmentId: Id,
      providerId: Id,
      /** Model chosen in the composer; overrides the provider's saved model for this run only. */
      model: z.string().min(1).max(200).optional(),
      goal: z.string().min(3).max(MAX_GOAL_LENGTH),
      /** Tokens returned by `attachments:pick`. */
      attachments: z.array(Id).max(MAX_ATTACHMENTS).optional(),
      /** Project knowledge documents mentioned with `@`. */
      mentions: z.array(Id).max(MAX_ATTACHMENTS).optional(),
      scope: ScopeProfile.optional(),
    })
    .strict(),
  /** Opens the file dialog; the main process reads the files and returns tokens and previews (never paths). */
  "attachments:pick": z.object({}).strict(),
  /** Pasted or dropped files, as base64 (the sandboxed renderer has no file paths). */
  "attachments:add": z
    .object({
      files: z
        .array(
          z
            .object({
              name: z.string().min(1).max(300),
              data: z
                .string()
                .max(MAX_ATTACHMENT_BASE64)
                .regex(/^[A-Za-z0-9+/]*={0,2}$/),
            })
            .strict(),
        )
        .min(1)
        .max(MAX_ATTACHMENTS),
    })
    .strict(),
  "attachments:discard": z.object({ token: Id }).strict(),
  "runs:cancel": z.object({ runId: Id }).strict(),
  "runs:list": z.object({ projectId: Id }).strict(),
  "runs:detail": z.object({ runId: Id }).strict(),
  "runs:resumeInfo": z.object({ runId: Id }).strict(),
  "runs:resume": z
    .object({ runId: Id, providerId: Id, model: z.string().min(1).max(200).optional() })
    .strict(),
  "runs:discard": z.object({ runId: Id }).strict(),
  "runs:approve": z
    .object({ approvalId: Id, decision: z.enum(["allow_once", "reject", "take_control"]) })
    .strict(),
  /** User hands the browser back after a takeover (OTP, CAPTCHA, manual step). */
  "control:return": z
    .object({ runId: Id, completed: z.boolean(), note: z.string().max(500).optional() })
    .strict(),
  "browser:bounds": z
    .object({
      x: z.number().int().min(0),
      y: z.number().int().min(0),
      width: z.number().int().min(0).max(20_000),
      height: z.number().int().min(0).max(20_000),
      visible: z.boolean(),
    })
    .strict(),
  "reports:open": z.object({ runId: Id, format: z.enum(["html", "json", "junit", "playwright"]) }).strict(),
  /** Builds the report as PDF, Word or Markdown and saves it where the user picks in the native save dialog. */
  "reports:export": z.object({ runId: Id, format: z.enum(["pdf", "docx", "md"]) }).strict(),
  /** Screenshot evidence as a data URL, for thumbnails and the viewer. */
  "evidence:get": z.object({ runId: Id, evidenceId: Id }).strict(),
  "diagnostics:get": z.object({}).strict(),
} as const satisfies Record<InvokeChannel, z.ZodType>;

// Every channel in the list has a schema and vice versa.
type _Exact = [keyof typeof invokeSchemas] extends [InvokeChannel]
  ? [InvokeChannel] extends [keyof typeof invokeSchemas]
    ? true
    : never
  : never;
export const CHANNELS_MATCH: _Exact = true;

export type InvokeInput<C extends InvokeChannel> = z.input<(typeof invokeSchemas)[C]>;
