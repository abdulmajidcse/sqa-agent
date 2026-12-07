import { newId } from "@sqa/shared";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { AppDatabase } from "./db";
import * as t from "./schema";

export type Project = typeof t.projects.$inferSelect;
export type Environment = typeof t.environments.$inferSelect;
export type ProviderConfigRow = typeof t.providerConfigs.$inferSelect;
export type TestRunRow = typeof t.testRuns.$inferSelect;
export type TestSuiteRow = typeof t.testSuites.$inferSelect;
export type TestCaseRow = typeof t.testCases.$inferSelect;
export type TestStepRow = typeof t.testSteps.$inferSelect;
export type AssertionRow = typeof t.assertions.$inferSelect;
export type EvidenceRow = typeof t.evidence.$inferSelect;
export type DiscoveryRow = typeof t.discoveries.$inferSelect;
export type ApprovalRow = typeof t.approvals.$inferSelect;
export type RunEventRow = typeof t.runEvents.$inferSelect;
export type ReportRow = typeof t.reports.$inferSelect;
export type DownloadRow = typeof t.downloads.$inferSelect;
export type FixtureRow = typeof t.fixtures.$inferSelect;
export type KnowledgeDocumentRow = typeof t.knowledgeDocuments.$inferSelect;
export type KnowledgeSectionRow = typeof t.knowledgeSections.$inferSelect;
export type ProjectMemoryRow = typeof t.projectMemories.$inferSelect;
export type WorkflowNodeRow = typeof t.workflowNodes.$inferSelect;
export type WorkflowTransitionRow = typeof t.workflowTransitions.$inferSelect;

/**
 * The built-in space for chats started without a project. It is a normal project row (runs, the browser profile and
 * knowledge need one) that project lists leave out and that cannot be deleted.
 */
export const DEFAULT_PROJECT_ID = "prj_default";

export class ProjectRepository {
  constructor(private readonly db: AppDatabase) {}

  /** Creates the built-in no-project space if it is missing. */
  async ensureDefault() {
    if (await this.get(DEFAULT_PROJECT_ID)) return;
    await this.db.insert(t.projects).values({ id: DEFAULT_PROJECT_ID, name: "No project", description: "" });
    await this.db.insert(t.browserProfiles).values({
      id: newId("bp"),
      projectId: DEFAULT_PROJECT_ID,
      partition: `persist:project-${DEFAULT_PROJECT_ID}`,
      persistent: true,
    });
  }

  /** The user's projects, newest first; the built-in no-project space is not one of them. */
  list() {
    return this.db.query.projects.findMany({
      where: and(isNull(t.projects.archivedAt), ne(t.projects.id, DEFAULT_PROJECT_ID)),
      orderBy: desc(t.projects.createdAt),
      with: { environments: { orderBy: asc(t.environments.createdAt) } },
    });
  }

  get(id: string) {
    return this.db.query.projects.findFirst({ where: eq(t.projects.id, id), with: { environments: true } });
  }

  async create(input: { name: string; description?: string }) {
    const id = newId("prj");
    await this.db.insert(t.projects).values({ id, name: input.name, description: input.description ?? "" });
    await this.db
      .insert(t.browserProfiles)
      .values({ id: newId("bp"), projectId: id, partition: `persist:project-${id}`, persistent: true });
    return (await this.get(id))!;
  }

  async update(
    id: string,
    patch: {
      name?: string;
      description?: string;
      defaultScope?: string | null;
      workspaceDir?: string | null;
    },
  ) {
    await this.db.update(t.projects).set(patch).where(eq(t.projects.id, id));
    return this.get(id);
  }

  /**
   * Deletes a project and everything recorded under it. Runs go first because they reference environments without a
   * cascade; their plans, steps, evidence rows, events and reports cascade from the run. Files on disk and stored
   * secrets are the caller's to remove (see `deleteProject` in the desktop app). Returns the deleted run ids.
   */
  async remove(id: string): Promise<string[] | null> {
    if (!(await this.db.query.projects.findFirst({ where: eq(t.projects.id, id) }))) return null;
    const runs = await this.db
      .select({ id: t.testRuns.id })
      .from(t.testRuns)
      .where(eq(t.testRuns.projectId, id));
    await this.db.delete(t.testRuns).where(eq(t.testRuns.projectId, id));
    await this.db.delete(t.knowledgeSections).where(eq(t.knowledgeSections.projectId, id));
    await this.db.delete(t.fixtures).where(eq(t.fixtures.projectId, id));
    await this.db.delete(t.evaluationExamples).where(eq(t.evaluationExamples.projectId, id));
    await this.db.delete(t.projects).where(eq(t.projects.id, id));
    return runs.map((r) => r.id);
  }

  async archive(id: string) {
    await this.db
      .update(t.projects)
      .set({ archivedAt: new Date().toISOString() })
      .where(eq(t.projects.id, id));
  }

  browserProfile(projectId: string) {
    return this.db.query.browserProfiles.findFirst({ where: eq(t.browserProfiles.projectId, projectId) });
  }

  async addEnvironment(input: Omit<typeof t.environments.$inferInsert, "id" | "createdAt">) {
    const id = newId("env");
    await this.db.insert(t.environments).values({ ...input, id });
    return (await this.environment(id))!;
  }

  async updateEnvironment(
    id: string,
    patch: Partial<Omit<typeof t.environments.$inferInsert, "id" | "projectId">>,
  ) {
    await this.db.update(t.environments).set(patch).where(eq(t.environments.id, id));
    return this.environment(id);
  }

  environment(id: string) {
    return this.db.query.environments.findFirst({ where: eq(t.environments.id, id) });
  }

  async deleteEnvironment(id: string) {
    await this.db.delete(t.environments).where(eq(t.environments.id, id));
  }
}

export class ProviderConfigRepository {
  constructor(private readonly db: AppDatabase) {}

  list() {
    return this.db.query.providerConfigs.findMany({ orderBy: asc(t.providerConfigs.createdAt) });
  }

  get(id: string) {
    return this.db.query.providerConfigs.findFirst({ where: eq(t.providerConfigs.id, id) });
  }

  async upsert(input: Omit<typeof t.providerConfigs.$inferInsert, "createdAt" | "id"> & { id?: string }) {
    const id = input.id ?? newId("prov");
    const values = { ...input, id };
    if (values.isDefault) await this.db.update(t.providerConfigs).set({ isDefault: false });
    await this.db
      .insert(t.providerConfigs)
      .values(values)
      .onConflictDoUpdate({ target: t.providerConfigs.id, set: { ...values, id: undefined } });
    return (await this.get(id))!;
  }

  async delete(id: string) {
    await this.db.delete(t.providerConfigs).where(eq(t.providerConfigs.id, id));
  }
}

export class RunRepository {
  constructor(private readonly db: AppDatabase) {}

  async create(input: Omit<typeof t.testRuns.$inferInsert, "id" | "startedAt" | "state">) {
    const id = newId("run");
    await this.db
      .insert(t.testRuns)
      .values({ ...input, id, state: "IDLE", startedAt: new Date().toISOString() });
    return (await this.get(id))!;
  }

  get(id: string) {
    return this.db.query.testRuns.findFirst({ where: eq(t.testRuns.id, id) });
  }

  listForProject(projectId: string) {
    return this.db.query.testRuns.findMany({
      where: eq(t.testRuns.projectId, projectId),
      orderBy: desc(t.testRuns.startedAt),
      with: { reports: true },
    });
  }

  /** Runs that were not terminal when the app last stopped. */
  unfinished() {
    return this.db.query.testRuns.findMany({ where: isNull(t.testRuns.endedAt) });
  }

  async update(id: string, patch: Partial<typeof t.testRuns.$inferInsert>) {
    await this.db.update(t.testRuns).set(patch).where(eq(t.testRuns.id, id));
  }

  /** Deletes a run (a chat); its plan, steps, evidence rows, events and reports cascade. Files are the caller's. */
  async remove(id: string) {
    await this.db.delete(t.testRuns).where(eq(t.testRuns.id, id));
  }

  /** Full run graph for reports and the UI. */
  detail(id: string) {
    return this.db.query.testRuns.findFirst({
      where: eq(t.testRuns.id, id),
      with: {
        project: true,
        environment: true,
        suites: { orderBy: asc(t.testSuites.ordinal) },
        cases: { orderBy: asc(t.testCases.ordinal) },
        steps: { orderBy: asc(t.testSteps.seq) },
        evidence: { orderBy: asc(t.evidence.createdAt) },
        discoveries: { orderBy: asc(t.discoveries.createdAt) },
        reports: true,
      },
    });
  }

  assertions(runId: string) {
    return this.db.query.assertions.findMany({
      where: eq(t.assertions.runId, runId),
      orderBy: asc(t.assertions.createdAt),
    });
  }

  approvals(runId: string) {
    return this.db.query.approvals.findMany({
      where: eq(t.approvals.runId, runId),
      orderBy: asc(t.approvals.createdAt),
    });
  }

  downloads(runId: string) {
    return this.db.query.downloads.findMany({
      where: eq(t.downloads.runId, runId),
      orderBy: asc(t.downloads.createdAt),
    });
  }

  workflow(runId: string) {
    return Promise.all([
      this.db.query.workflowNodes.findMany({ where: eq(t.workflowNodes.runId, runId) }),
      this.db.query.workflowTransitions.findMany({ where: eq(t.workflowTransitions.runId, runId) }),
    ]).then(([nodes, transitions]) => ({ nodes, transitions }));
  }
}

/**
 * Persists the run's plan, steps and evidence. Every write here is mirrored by an append-only run event, written by
 * the agent runtime, so the tables are a projection and the event log is the audit trail.
 */
export class RunDataRepository {
  constructor(private readonly db: AppDatabase) {}

  insertSuite(row: typeof t.testSuites.$inferInsert) {
    return this.db.insert(t.testSuites).values(row);
  }
  insertCase(row: typeof t.testCases.$inferInsert) {
    return this.db.insert(t.testCases).values(row);
  }
  updateCase(id: string, patch: Partial<typeof t.testCases.$inferInsert>) {
    return this.db.update(t.testCases).set(patch).where(eq(t.testCases.id, id));
  }
  insertStep(row: typeof t.testSteps.$inferInsert) {
    return this.db.insert(t.testSteps).values(row);
  }
  updateStep(id: string, patch: Partial<typeof t.testSteps.$inferInsert>) {
    return this.db.update(t.testSteps).set(patch).where(eq(t.testSteps.id, id));
  }
  insertAssertion(row: typeof t.assertions.$inferInsert) {
    return this.db.insert(t.assertions).values(row);
  }
  insertEvidence(row: typeof t.evidence.$inferInsert) {
    return this.db.insert(t.evidence).values(row);
  }
  insertDiscovery(row: typeof t.discoveries.$inferInsert) {
    return this.db.insert(t.discoveries).values(row);
  }
  updateDiscovery(id: string, patch: Partial<typeof t.discoveries.$inferInsert>) {
    return this.db.update(t.discoveries).set(patch).where(eq(t.discoveries.id, id));
  }
  insertWorkflowNode(row: typeof t.workflowNodes.$inferInsert) {
    return this.db.insert(t.workflowNodes).values(row).onConflictDoNothing();
  }
  insertWorkflowTransition(row: typeof t.workflowTransitions.$inferInsert) {
    return this.db.insert(t.workflowTransitions).values(row);
  }
  insertApproval(row: typeof t.approvals.$inferInsert) {
    return this.db.insert(t.approvals).values(row);
  }
  decideApproval(id: string, decision: string) {
    return this.db
      .update(t.approvals)
      .set({ decision, decidedAt: new Date().toISOString() })
      .where(eq(t.approvals.id, id));
  }
  insertDownload(row: typeof t.downloads.$inferInsert) {
    return this.db.insert(t.downloads).values(row);
  }
  updateDownload(id: string, patch: Partial<typeof t.downloads.$inferInsert>) {
    return this.db.update(t.downloads).set(patch).where(eq(t.downloads.id, id));
  }
  getDownload(id: string) {
    return this.db.query.downloads.findFirst({ where: eq(t.downloads.id, id) });
  }
  async upsertReport(row: Omit<typeof t.reports.$inferInsert, "id">) {
    await this.db
      .insert(t.reports)
      .values({ ...row, id: newId("rep") })
      .onConflictDoUpdate({
        target: [t.reports.runId, t.reports.format],
        set: { storagePath: row.storagePath, sha256: row.sha256, createdAt: new Date().toISOString() },
      });
  }
  evidenceById(id: string) {
    return this.db.query.evidence.findFirst({ where: eq(t.evidence.id, id) });
  }
}

export class RunEventRepository {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: AppDatabase) {}

  /**
   * Append-only: seq is assigned inside the INSERT itself, and appends are serialized so concurrent callers in the
   * same process never compute the same seq. Rows are never updated.
   */
  append(runId: string, type: string, payload: unknown): Promise<number> {
    const next = this.tail.then(async () => {
      const [row] = await this.db
        .insert(t.runEvents)
        .values({
          runId,
          seq: sql`(SELECT COALESCE(MAX(${t.runEvents.seq}), 0) + 1 FROM ${t.runEvents} WHERE ${t.runEvents.runId} = ${runId})`,
          type,
          payload,
        })
        .returning({ seq: t.runEvents.seq });
      return row!.seq;
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  list(runId: string, afterSeq = 0) {
    return this.db.query.runEvents
      .findMany({ where: eq(t.runEvents.runId, runId), orderBy: asc(t.runEvents.seq) })
      .then((rows) => rows.filter((r) => r.seq > afterSeq));
  }

  byType(runId: string, type: string) {
    return this.db.query.runEvents.findMany({
      where: and(eq(t.runEvents.runId, runId), eq(t.runEvents.type, type)),
      orderBy: asc(t.runEvents.seq),
    });
  }
}

export class FixtureRepository {
  constructor(private readonly db: AppDatabase) {}
  list(projectId: string | null) {
    return this.db.query.fixtures
      .findMany({ orderBy: asc(t.fixtures.createdAt) })
      .then((rows) => rows.filter((r) => r.projectId === null || r.projectId === projectId));
  }
  get(id: string) {
    return this.db.query.fixtures.findFirst({ where: eq(t.fixtures.id, id) });
  }
  async upsert(row: typeof t.fixtures.$inferInsert) {
    await this.db.insert(t.fixtures).values(row).onConflictDoUpdate({ target: t.fixtures.id, set: row });
  }
  delete(id: string) {
    return this.db.delete(t.fixtures).where(eq(t.fixtures.id, id));
  }
}

export class KnowledgeRepository {
  constructor(private readonly db: AppDatabase) {}

  documents(projectId: string) {
    return this.db.query.knowledgeDocuments.findMany({
      where: eq(t.knowledgeDocuments.projectId, projectId),
      orderBy: desc(t.knowledgeDocuments.createdAt),
    });
  }

  async latestVersion(projectId: string, title: string) {
    const docs = await this.db.query.knowledgeDocuments.findMany({
      where: and(eq(t.knowledgeDocuments.projectId, projectId), eq(t.knowledgeDocuments.title, title)),
      orderBy: desc(t.knowledgeDocuments.version),
    });
    return docs[0];
  }

  async addDocument(
    doc: typeof t.knowledgeDocuments.$inferInsert,
    sections: Omit<typeof t.knowledgeSections.$inferInsert, "id" | "documentId" | "projectId">[],
  ) {
    await this.db.insert(t.knowledgeDocuments).values(doc);
    for (const s of sections) {
      await this.db
        .insert(t.knowledgeSections)
        .values({ ...s, id: newId("ks"), documentId: doc.id, projectId: doc.projectId });
    }
  }

  markSuperseded(id: string, by: string) {
    return this.db
      .update(t.knowledgeDocuments)
      .set({ supersededBy: by })
      .where(eq(t.knowledgeDocuments.id, id));
  }

  setApproval(id: string, approvalStatus: string) {
    return this.db
      .update(t.knowledgeDocuments)
      .set({ approvalStatus })
      .where(eq(t.knowledgeDocuments.id, id));
  }

  deleteDocument(id: string) {
    return this.db.delete(t.knowledgeDocuments).where(eq(t.knowledgeDocuments.id, id));
  }

  /**
   * Deletes one version and its sections (they cascade). The version it superseded takes its place in the chain, so
   * deleting the newest version makes the previous one current again.
   */
  async removeVersion(projectId: string, id: string) {
    const doc = await this.db.query.knowledgeDocuments.findFirst({
      where: and(eq(t.knowledgeDocuments.projectId, projectId), eq(t.knowledgeDocuments.id, id)),
    });
    if (!doc) return false;
    await this.db
      .update(t.knowledgeDocuments)
      .set({ supersededBy: doc.supersededBy })
      .where(eq(t.knowledgeDocuments.supersededBy, id));
    await this.db.delete(t.knowledgeSections).where(eq(t.knowledgeSections.documentId, id));
    await this.db.delete(t.knowledgeDocuments).where(eq(t.knowledgeDocuments.id, id));
    return true;
  }

  /** Sections of approved, non-superseded documents only. */
  async activeSections(projectId: string) {
    const docs = await this.db.query.knowledgeDocuments.findMany({
      where: and(
        eq(t.knowledgeDocuments.projectId, projectId),
        eq(t.knowledgeDocuments.approvalStatus, "approved"),
        isNull(t.knowledgeDocuments.supersededBy),
      ),
    });
    const byId = new Map(docs.map((d) => [d.id, d]));
    const sections = await this.db.query.knowledgeSections.findMany({
      where: eq(t.knowledgeSections.projectId, projectId),
      orderBy: asc(t.knowledgeSections.ordinal),
    });
    return sections
      .filter((s) => byId.has(s.documentId))
      .map((s) => ({ section: s, document: byId.get(s.documentId)! }));
  }

  /** All sections of the given documents, in order (for documents mentioned in a goal). */
  sections(documentIds: string[]) {
    return this.db.query.knowledgeSections.findMany({
      where: inArray(t.knowledgeSections.documentId, documentIds),
      orderBy: asc(t.knowledgeSections.ordinal),
    });
  }

  section(id: string) {
    return this.db.query.knowledgeSections.findFirst({ where: eq(t.knowledgeSections.id, id) });
  }
}

export class MemoryRepository {
  constructor(private readonly db: AppDatabase) {}
  list(projectId: string) {
    return this.db.query.projectMemories.findMany({
      where: eq(t.projectMemories.projectId, projectId),
      orderBy: asc(t.projectMemories.type),
    });
  }
  async upsert(row: Omit<typeof t.projectMemories.$inferInsert, "id"> & { id?: string }) {
    const { id: given, ...values } = row;
    const id = given ?? newId("mem");
    await this.db
      .insert(t.projectMemories)
      .values({ ...values, id })
      .onConflictDoUpdate({
        target: t.projectMemories.id,
        set: { ...values, updatedAt: new Date().toISOString() },
      });
    return id;
  }
  get(projectId: string, id: string) {
    return this.db.query.projectMemories.findFirst({
      where: and(eq(t.projectMemories.projectId, projectId), eq(t.projectMemories.id, id)),
    });
  }
  /** User edits: change the text and/or confirm. Scoped to the project so an id from another project does nothing. */
  async update(projectId: string, id: string, patch: { key?: string; value?: string; confirmed?: boolean }) {
    const rows = await this.db
      .update(t.projectMemories)
      .set({ ...patch, updatedAt: new Date().toISOString() })
      .where(and(eq(t.projectMemories.projectId, projectId), eq(t.projectMemories.id, id)))
      .returning({ id: t.projectMemories.id });
    return rows.length > 0;
  }
  async remove(projectId: string, id: string) {
    const rows = await this.db
      .delete(t.projectMemories)
      .where(and(eq(t.projectMemories.projectId, projectId), eq(t.projectMemories.id, id)))
      .returning({ id: t.projectMemories.id });
    return rows.length > 0;
  }
  delete(id: string) {
    return this.db.delete(t.projectMemories).where(eq(t.projectMemories.id, id));
  }
}

export class EvaluationRepository {
  constructor(private readonly db: AppDatabase) {}
  list(projectId: string | null) {
    return this.db.query.evaluationExamples
      .findMany({ orderBy: desc(t.evaluationExamples.createdAt) })
      .then((r) => r.filter((x) => projectId === null || x.projectId === projectId));
  }
  async add(row: Omit<typeof t.evaluationExamples.$inferInsert, "id">) {
    const id = newId("eval");
    await this.db.insert(t.evaluationExamples).values({ ...row, id });
    return id;
  }
}

export type DataSourceQuery = {
  name: string;
  description: string;
  sql: string;
  params: { name: string; type: string }[];
};

export class ToolSettingsRepository {
  constructor(private readonly db: AppDatabase) {}
  async get(projectId: string) {
    const row = await this.db.query.projectToolSettings.findFirst({
      where: eq(t.projectToolSettings.projectId, projectId),
    });
    return { enabled: row?.enabled ?? [], disabled: row?.disabled ?? [] };
  }
  async set(projectId: string, settings: { enabled: string[]; disabled: string[] }) {
    await this.db
      .insert(t.projectToolSettings)
      .values({ projectId, ...settings })
      .onConflictDoUpdate({
        target: t.projectToolSettings.projectId,
        set: { ...settings, updatedAt: sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` },
      });
    return this.get(projectId);
  }
}

export class DataSourceRepository {
  constructor(private readonly db: AppDatabase) {}
  list(projectId: string) {
    return this.db.query.dataSources.findMany({
      where: eq(t.dataSources.projectId, projectId),
      orderBy: asc(t.dataSources.name),
    });
  }
  async upsert(row: Omit<typeof t.dataSources.$inferInsert, "id" | "createdAt"> & { id?: string }) {
    const id = row.id ?? newId("ds");
    await this.db
      .insert(t.dataSources)
      .values({ ...row, id })
      .onConflictDoUpdate({
        target: t.dataSources.id,
        set: {
          name: row.name,
          kind: row.kind,
          location: row.location,
          queries: row.queries,
          maxRows: row.maxRows,
        },
      });
    return id;
  }
  remove(id: string) {
    return this.db.delete(t.dataSources).where(eq(t.dataSources.id, id));
  }
}

export function createRepositories(db: AppDatabase) {
  return {
    projects: new ProjectRepository(db),
    providers: new ProviderConfigRepository(db),
    runs: new RunRepository(db),
    runData: new RunDataRepository(db),
    events: new RunEventRepository(db),
    fixtures: new FixtureRepository(db),
    knowledge: new KnowledgeRepository(db),
    memory: new MemoryRepository(db),
    evaluations: new EvaluationRepository(db),
    toolSettings: new ToolSettingsRepository(db),
    dataSources: new DataSourceRepository(db),
  };
}
export type Repositories = ReturnType<typeof createRepositories>;
