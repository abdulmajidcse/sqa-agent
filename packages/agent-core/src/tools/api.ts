import { DatabaseSync } from "node:sqlite";
import { hostAllowed } from "@sqa/policy-engine";
import { type AnyTool, defineTool } from "@sqa/tool-registry";
import { z } from "zod";
import type { ToolContext } from "../context";

/**
 * API and database tools. Both are disabled by default and must be enabled per project. Neither lets the model run
 * code: API calls are limited to the environment's allowed hosts and go through the same policy as browser actions
 * (only GET is read-only), and database tools run queries the user wrote, by name, with typed parameters, on a
 * connection opened read-only.
 */
function base(name: string, description: string, category: "api") {
  return {
    name,
    description,
    category,
    environments: "all" as const,
    enabledByDefault: false,
    audit: { category, recordsArguments: true },
  };
}

const MAX_BODY_BYTES = 64 * 1024;
const HEADER_DENY = /^(authorization|cookie|proxy-|host$|content-length$|connection$)/i;

const ApiInput = z
  .object({
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
    url: z.string().url().max(2000),
    headers: z.record(z.string().max(100), z.string().max(1000)).default({}),
    json: z.unknown().optional(),
    /** Use a stored secret as a bearer token, e.g. an API key. The model never sees its value. */
    bearerSecretRef: z.string().max(100).optional(),
  })
  .strict();

/** Risk the policy engine uses for an API call: only GET/HEAD read. */
export function apiRisk(method: string) {
  if (method === "GET" || method === "HEAD") return "read" as const;
  if (method === "DELETE") return "destructive" as const;
  return "mutate" as const;
}

export const apiTools: AnyTool<ToolContext>[] = [
  defineTool({
    ...base(
      "api_request",
      "Call an HTTP API on one of the environment's allowed hosts and record the response as evidence. GET and HEAD are read-only; other methods change data and follow the safety policy. Bodies are limited to 64 KB.",
      "api",
    ),
    input: ApiInput,
    output: z.object({
      evidenceId: z.string(),
      status: z.number(),
      headers: z.record(z.string(), z.string()),
      body: z.unknown(),
      truncated: z.boolean(),
    }),
    // Declared as the highest risk the tool can have; the runtime narrows it per call (see `riskOf`).
    risk: "mutate",
    approval: "policy",
    mutating: true,
    handler: async (input: z.infer<typeof ApiInput>, ctx) => {
      const url = new URL(input.url);
      if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new Error("only http and https are allowed");
      if (!hostAllowed(url.hostname, ctx.environment.allowedDomains))
        throw new Error(`${url.hostname} is not in the environment's allowed domains`);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.headers)) {
        if (HEADER_DENY.test(k))
          throw new Error(`header ${k} is not allowed; use bearerSecretRef for credentials`);
        headers[k] = v;
      }
      if (input.bearerSecretRef) {
        const token = await ctx.secret(input.bearerSecretRef);
        if (!token) throw new Error(`no stored secret named "${input.bearerSecretRef}"`);
        headers.authorization = `Bearer ${token}`;
      }
      let body: string | undefined;
      if (input.json !== undefined) {
        body = JSON.stringify(input.json);
        headers["content-type"] = "application/json";
      }
      const res = await fetch(url, {
        method: input.method,
        headers,
        body,
        // Redirects could leave the allowed hosts; follow none.
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const truncated = buf.length > MAX_BODY_BYTES;
      const text = buf.subarray(0, MAX_BODY_BYTES).toString("utf8");
      let parsed: unknown = text;
      if (!truncated && /json/i.test(res.headers.get("content-type") ?? ""))
        try {
          parsed = JSON.parse(text);
        } catch {}
      const responseHeaders: Record<string, string> = {};
      for (const [k, v] of res.headers) if (!/^set-cookie$/i.test(k)) responseHeaders[k] = v;
      const redacted = ctx.redactor.value({ status: res.status, headers: responseHeaders, body: parsed });
      const ev = await ctx.evidence.json(
        "api_response",
        `${input.method} ${url.pathname} → ${res.status}`,
        {
          request: { method: input.method, url: url.toString(), headers: input.headers, json: input.json },
          response: redacted,
          truncated,
        },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "api",
      );
      return { evidenceId: ev.id, ...redacted, truncated };
    },
  }),
  defineTool({
    ...base(
      "db_list_queries",
      "List the read-only database queries the project defined, with their parameters. You can only run these, by name.",
      "api",
    ),
    input: z.object({}).strict(),
    output: z.object({
      sources: z.array(
        z.object({
          source: z.string(),
          queries: z.array(
            z.object({
              name: z.string(),
              description: z.string(),
              params: z.array(z.object({ name: z.string(), type: z.string() })),
            }),
          ),
        }),
      ),
    }),
    risk: "none",
    approval: "never",
    mutating: false,
    handler: async (_: Record<string, never>, ctx) => {
      const sources = await ctx.repos.dataSources.list(ctx.projectId);
      return {
        sources: sources.map((s) => ({
          source: s.name,
          queries: s.queries.map((q) => ({ name: q.name, description: q.description, params: q.params })),
        })),
      };
    },
  }),
  defineTool({
    ...base(
      "db_query",
      "Run one of the project's named read-only queries with typed parameters and record the rows as evidence. You cannot write SQL.",
      "api",
    ),
    input: z
      .object({
        source: z.string().min(1).max(100),
        query: z.string().min(1).max(100),
        params: z
          .record(z.string().max(60), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]))
          .default({}),
      })
      .strict(),
    output: z.object({
      evidenceId: z.string(),
      rows: z.array(z.record(z.string(), z.unknown())),
      rowCount: z.number(),
      truncated: z.boolean(),
    }),
    risk: "read",
    approval: "policy",
    mutating: false,
    handler: async (
      input: { source: string; query: string; params: Record<string, string | number | boolean | null> },
      ctx,
    ) => {
      const source = (await ctx.repos.dataSources.list(ctx.projectId)).find((s) => s.name === input.source);
      if (!source) throw new Error(`no data source named "${input.source}"`);
      const q = source.queries.find((x) => x.name === input.query);
      if (!q) throw new Error(`no query named "${input.query}" in ${source.name}`);
      const values: Record<string, string | number | null> = {};
      for (const p of q.params) {
        const v = input.params[p.name];
        if (v === undefined) throw new Error(`missing parameter ${p.name}`);
        if (p.type === "number" && typeof v !== "number") throw new Error(`${p.name} must be a number`);
        if (p.type === "string" && typeof v !== "string") throw new Error(`${p.name} must be a string`);
        values[p.name] = typeof v === "boolean" ? Number(v) : v;
      }
      const extra = Object.keys(input.params).filter((k) => !q.params.some((p) => p.name === k));
      if (extra.length) throw new Error(`unknown parameter(s): ${extra.join(", ")}`);
      const { rows, truncated } = runReadOnlyQuery(
        source.kind,
        source.location,
        q.sql,
        values,
        source.maxRows,
      );
      const redacted = ctx.redactor.value(rows) as Record<string, unknown>[];
      const ev = await ctx.evidence.json(
        "api_response",
        `Query ${source.name}.${q.name}: ${rows.length} row(s)`,
        { source: source.name, query: q.name, params: input.params, rows: redacted, truncated },
        { caseId: ctx.step.caseId, stepId: ctx.step.id },
        "database",
      );
      return { evidenceId: ev.id, rows: redacted, rowCount: rows.length, truncated };
    },
  }),
];

/** Accepts a single SELECT (or WITH … SELECT) statement; returns it without a trailing semicolon. */
export function validateReadOnlySql(sql: string) {
  const text = sql.trim().replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(text) || text.includes(";"))
    throw new Error("only a single SELECT statement is allowed");
  return text;
}

/**
 * Opens the database read-only and runs a single statement with named parameters. Statements other than a plain
 * SELECT/WITH are refused before running, as defence in depth on top of the read-only connection.
 */
export function runReadOnlyQuery(
  kind: string,
  location: string,
  sql: string,
  params: Record<string, string | number | null>,
  maxRows: number,
) {
  if (kind !== "sqlite") throw new Error(`data source kind ${kind} is not supported yet`);
  const text = validateReadOnlySql(sql);
  const db = new DatabaseSync(location, { readOnly: true });
  try {
    const stmt = db.prepare(text);
    const rows: Record<string, unknown>[] = [];
    let truncated = false;
    for (const row of stmt.iterate(params) as Iterable<Record<string, unknown>>) {
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
    return { rows, truncated };
  } finally {
    db.close();
  }
}
