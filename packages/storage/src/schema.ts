import { relations, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const createdAt = () => text("created_at").notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  defaultScope: text("default_scope"),
  /** Folder the agent's commands and file tools work in; null means the user's home folder. */
  workspaceDir: text("workspace_dir"),
  createdAt: createdAt(),
  archivedAt: text("archived_at"),
});

export const environments = sqliteTable(
  "environments",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    baseUrl: text("base_url").notNull(),
    /** User-declared kind; the policy engine still treats unknown as production. */
    kind: text("kind").notNull(),
    allowedDomains: json<string[]>("allowed_domains").notNull(),
    /** Names of secrets in the credential store (never the values). */
    credentialRefs: json<Record<string, string>>("credential_refs").notNull(),
    qaRecordPrefixes: json<string[]>("qa_record_prefixes").notNull(),
    /**
     * What the agent may do: read_only, ask (changes need approval) or full (no approvals). Null keeps the
     * environment-based policy (production-like targets read-only, others free except destructive actions).
     */
    actionMode: text("action_mode"),
    createdAt: createdAt(),
  },
  (t) => [index("environments_project_idx").on(t.projectId)],
);

export const providerConfigs = sqliteTable("provider_configs", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  type: text("type").notNull(),
  baseUrl: text("base_url"),
  model: text("model").notNull(),
  /** Credential-store key for the API key. The key itself is never stored here. */
  apiKeyRef: text("api_key_ref"),
  customHeaders: json<Record<string, string>>("custom_headers").notNull(),
  timeoutMs: integer("timeout_ms").notNull().default(120000),
  maxRetries: integer("max_retries").notNull().default(2),
  capabilityOverrides: json<Record<string, unknown>>("capability_overrides").notNull(),
  isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
  createdAt: createdAt(),
});

export const browserProfiles = sqliteTable("browser_profiles", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  partition: text("partition").notNull().unique(),
  persistent: integer("persistent", { mode: "boolean" }).notNull(),
  createdAt: createdAt(),
});

export const testRuns = sqliteTable(
  "test_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id),
    providerConfigId: text("provider_config_id").notNull(),
    providerLabel: text("provider_label").notNull(),
    goal: text("goal").notNull(),
    scope: text("scope").notNull(),
    effectiveEnvironmentKind: text("effective_environment_kind").notNull(),
    /** Action mode the run used (see ActionMode); older runs have none and used the environment-based policy. */
    actionMode: text("action_mode"),
    /** Agent setup: "single" (one agent) or "team" (planner, executor and reviewer); older runs have none. */
    agents: text("agents"),
    /** Whether the run captures screenshots as evidence (off: a text record of the page instead); older runs did. */
    screenshots: integer("screenshots", { mode: "boolean" }),
    state: text("state").notNull(),
    stepCount: integer("step_count").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    summary: text("summary"),
    failureReason: text("failure_reason"),
    startedAt: text("started_at").notNull(),
    endedAt: text("ended_at"),
  },
  (t) => [index("test_runs_project_idx").on(t.projectId)],
);

export const testSuites = sqliteTable("test_suites", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => testRuns.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  objective: text("objective").notNull().default(""),
  ordinal: integer("ordinal").notNull(),
  createdAt: createdAt(),
});

export const testCases = sqliteTable(
  "test_cases",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => testRuns.id, { onDelete: "cascade" }),
    suiteId: text("suite_id")
      .notNull()
      .references(() => testSuites.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    title: text("title").notNull(),
    objective: text("objective").notNull(),
    priority: text("priority").notNull(),
    severity: text("severity").notNull(),
    preconditions: json<string[]>("preconditions").notNull(),
    testData: json<Record<string, string>>("test_data").notNull(),
    expected: text("expected").notNull(),
    actual: text("actual"),
    /** null until resolved: planned or running. */
    status: text("status"),
    statusReason: text("status_reason"),
    failureClassification: text("failure_classification"),
    blocker: text("blocker"),
    requirementRefs: json<string[]>("requirement_refs").notNull(),
    dependsOn: json<string[]>("depends_on").notNull(),
    regressionEligible: integer("regression_eligible", { mode: "boolean" }).notNull().default(false),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
  },
  (t) => [index("test_cases_run_idx").on(t.runId)],
);

export const testSteps = sqliteTable(
  "test_steps",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => testRuns.id, { onDelete: "cascade" }),
    caseId: text("case_id"),
    seq: integer("seq").notNull(),
    tool: text("tool").notNull(),
    /** Redacted arguments. */
    arguments: json<unknown>("arguments").notNull(),
    reason: text("reason"),
    actionKey: text("action_key").notNull(),
    risk: text("risk").notNull(),
    policyDecision: text("policy_decision").notNull(),
    ok: integer("ok", { mode: "boolean" }),
    error: text("error"),
    durationMs: integer("duration_ms"),
    urlBefore: text("url_before"),
    urlAfter: text("url_after"),
    createdAt: createdAt(),
  },
  (t) => [index("test_steps_run_idx").on(t.runId)],
);

export const assertions = sqliteTable(
  "assertions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => testRuns.id, { onDelete: "cascade" }),
    caseId: text("case_id").notNull(),
    stepId: text("step_id"),
    kind: text("kind").notNull(),
    /** deterministic assertions are evaluated by the app; ai assertions are recorded opinions. */
    method: text("method").notNull(),
    description: text("description").notNull(),
    expected: text("expected").notNull(),
    actual: text("actual").notNull(),
    passed: integer("passed", { mode: "boolean" }).notNull(),
    evidenceIds: json<string[]>("evidence_ids").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("assertions_case_idx").on(t.caseId)],
);

export const discoveries = sqliteTable(
  "discoveries",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => testRuns.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull().default(""),
    url: text("url"),
    source: text("source").notNull(),
    confidence: text("confidence").notNull(),
    verification: text("verification").notNull(),
    coveredByCaseIds: json<string[]>("covered_by_case_ids").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("discoveries_run_idx").on(t.runId)],
);

export const workflowNodes = sqliteTable("workflow_nodes", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => testRuns.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  label: text("label").notNull(),
  kind: text("kind").notNull(),
  source: text("source").notNull(),
  confidence: text("confidence").notNull(),
  verification: text("verification").notNull(),
});

export const workflowTransitions = sqliteTable("workflow_transitions", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => testRuns.id, { onDelete: "cascade" }),
  fromKey: text("from_key").notNull(),
  toKey: text("to_key").notNull(),
  action: text("action").notNull(),
  actor: text("actor"),
  preconditions: json<string[]>("preconditions").notNull(),
  source: text("source").notNull(),
  confidence: text("confidence").notNull(),
  verification: text("verification").notNull(),
});

export const evidence = sqliteTable(
  "evidence",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => testRuns.id, { onDelete: "cascade" }),
    caseId: text("case_id"),
    stepId: text("step_id"),
    type: text("type").notNull(),
    source: text("source").notNull(),
    title: text("title").notNull(),
    redaction: text("redaction").notNull(),
    contentHash: text("content_hash").notNull(),
    /** Path relative to the run's evidence directory, or null for inline evidence. */
    storagePath: text("storage_path"),
    mimeType: text("mime_type"),
    inline: json<unknown>("inline"),
    createdAt: createdAt(),
  },
  (t) => [index("evidence_run_idx").on(t.runId)],
);

export const approvals = sqliteTable("approvals", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => testRuns.id, { onDelete: "cascade" }),
  stepId: text("step_id"),
  tool: text("tool").notNull(),
  actionKey: text("action_key").notNull(),
  requestedAction: text("requested_action").notNull(),
  targetDomain: text("target_domain").notNull(),
  targetRecord: text("target_record"),
  environmentKind: text("environment_kind").notNull(),
  expectedEffect: text("expected_effect").notNull(),
  risk: text("risk").notNull(),
  decision: text("decision"),
  decidedAt: text("decided_at"),
  createdAt: createdAt(),
});

export const fixtures = sqliteTable("fixtures", {
  id: text("id").primaryKey(),
  projectId: text("project_id"),
  source: text("source").notNull(),
  displayName: text("display_name").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sha256: text("sha256").notNull(),
  purpose: text("purpose").notNull(),
  storagePath: text("storage_path").notNull(),
  allowedEnvironments: json<string[]>("allowed_environments").notNull(),
  allowedDomains: json<string[]>("allowed_domains").notNull(),
  expiresAt: text("expires_at"),
  requiresConfirmation: integer("requires_confirmation", { mode: "boolean" }).notNull(),
  createdAt: createdAt(),
});

export const downloads = sqliteTable("downloads", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => testRuns.id, { onDelete: "cascade" }),
  caseId: text("case_id"),
  filename: text("filename").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sha256: text("sha256").notNull(),
  quarantinePath: text("quarantine_path").notNull(),
  sourceUrl: text("source_url").notNull(),
  state: text("state").notNull(),
  analysis: json<unknown>("analysis"),
  createdAt: createdAt(),
});

export const knowledgeDocuments = sqliteTable("knowledge_documents", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  source: text("source").notNull(),
  mimeType: text("mime_type").notNull(),
  version: integer("version").notNull(),
  approvalStatus: text("approval_status").notNull(),
  environment: text("environment"),
  effectiveDate: text("effective_date"),
  supersededBy: text("superseded_by"),
  sha256: text("sha256").notNull(),
  createdAt: createdAt(),
});

export const knowledgeSections = sqliteTable(
  "knowledge_sections",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => knowledgeDocuments.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    heading: text("heading").notNull(),
    content: text("content").notNull(),
  },
  (t) => [index("knowledge_sections_project_idx").on(t.projectId)],
);

export const projectMemories = sqliteTable("project_memories", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  key: text("key").notNull(),
  value: text("value").notNull(),
  confirmed: integer("confirmed", { mode: "boolean" }).notNull(),
  originRunId: text("origin_run_id"),
  evidenceIds: json<string[]>("evidence_ids").notNull(),
  createdAt: createdAt(),
  updatedAt: text("updated_at"),
});

export const evaluationExamples = sqliteTable("evaluation_examples", {
  id: text("id").primaryKey(),
  projectId: text("project_id"),
  goal: text("goal").notNull(),
  initialState: json<unknown>("initial_state").notNull(),
  expectations: json<unknown>("expectations").notNull(),
  approved: integer("approved", { mode: "boolean" }).notNull(),
  sourceRunId: text("source_run_id"),
  createdAt: createdAt(),
});

/** Append-only. Rows are never updated or deleted except by retention cleanup of a whole run. */
export const runEvents = sqliteTable(
  "run_events",
  {
    runId: text("run_id")
      .notNull()
      .references(() => testRuns.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    payload: json<unknown>("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.seq] })],
);

export const reports = sqliteTable(
  "reports",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => testRuns.id, { onDelete: "cascade" }),
    format: text("format").notNull(),
    storagePath: text("storage_path").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("reports_run_format_idx").on(t.runId, t.format)],
);

/**
 * Opt-in tools per project. API and database tools are off unless listed in `enabled`; `disabled` turns off any tool.
 */
export const projectToolSettings = sqliteTable("project_tool_settings", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  enabled: json<string[]>("enabled").notNull(),
  disabled: json<string[]>("disabled").notNull(),
  updatedAt: text("updated_at").notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

/**
 * Read-only data sources and the named queries the user wrote for them. The model can only run a query by name with
 * typed parameters; it never sees or sends SQL. Connection secrets live in the credential store (`secretRef`).
 */
export const dataSources = sqliteTable(
  "data_sources",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    /** For SQLite, a file path chosen by the user; for future drivers, a credential-store reference. */
    location: text("location").notNull(),
    queries:
      json<{ name: string; description: string; sql: string; params: { name: string; type: string }[] }[]>(
        "queries",
      ).notNull(),
    maxRows: integer("max_rows").notNull().default(200),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("data_sources_project_name_idx").on(t.projectId, t.name)],
);

export const projectsRelations = relations(projects, ({ many }) => ({
  environments: many(environments),
  runs: many(testRuns),
}));
export const environmentsRelations = relations(environments, ({ one }) => ({
  project: one(projects, { fields: [environments.projectId], references: [projects.id] }),
}));
export const testRunsRelations = relations(testRuns, ({ one, many }) => ({
  project: one(projects, { fields: [testRuns.projectId], references: [projects.id] }),
  environment: one(environments, { fields: [testRuns.environmentId], references: [environments.id] }),
  suites: many(testSuites),
  cases: many(testCases),
  steps: many(testSteps),
  evidence: many(evidence),
  discoveries: many(discoveries),
  reports: many(reports),
}));
export const testSuitesRelations = relations(testSuites, ({ one, many }) => ({
  run: one(testRuns, { fields: [testSuites.runId], references: [testRuns.id] }),
  cases: many(testCases),
}));
export const testCasesRelations = relations(testCases, ({ one }) => ({
  run: one(testRuns, { fields: [testCases.runId], references: [testRuns.id] }),
  suite: one(testSuites, { fields: [testCases.suiteId], references: [testSuites.id] }),
}));
export const testStepsRelations = relations(testSteps, ({ one }) => ({
  run: one(testRuns, { fields: [testSteps.runId], references: [testRuns.id] }),
}));
export const evidenceRelations = relations(evidence, ({ one }) => ({
  run: one(testRuns, { fields: [evidence.runId], references: [testRuns.id] }),
}));
export const discoveriesRelations = relations(discoveries, ({ one }) => ({
  run: one(testRuns, { fields: [discoveries.runId], references: [testRuns.id] }),
}));
export const reportsRelations = relations(reports, ({ one }) => ({
  run: one(testRuns, { fields: [reports.runId], references: [testRuns.id] }),
}));
