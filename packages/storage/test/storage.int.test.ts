import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appliedMigrations,
  createRepositories,
  DEFAULT_PROJECT_ID,
  EncryptedFileCredentialStore,
  openStorage,
  type Storage,
} from "../src";
import { MIGRATIONS } from "../src/migrations.generated";

let dir: string;
let storage: Storage;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sqa-storage-"));
  storage = openStorage(join(dir, "app.db"));
});
afterEach(() => {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("storage", () => {
  it("applies migrations once and persists projects across reopen", async () => {
    const repos = createRepositories(storage.db);
    const project = await repos.projects.create({ name: "Demo" });
    await repos.projects.addEnvironment({
      projectId: project.id,
      name: "Local",
      baseUrl: "http://127.0.0.1:4010",
      kind: "local",
      allowedDomains: ["127.0.0.1"],
      credentialRefs: { username: "demo-user" },
      qaRecordPrefixes: [],
    });
    storage.close();
    storage = openStorage(join(dir, "app.db"));
    // Every bundled migration applied exactly once, in order.
    expect(appliedMigrations(storage.raw)).toEqual(MIGRATIONS.map((m) => m.tag));
    const list = await createRepositories(storage.db).projects.list();
    expect(list).toHaveLength(1);
    expect(list[0]!.name).toBe("Demo");
    expect(list[0]!.environments[0]!.allowedDomains).toEqual(["127.0.0.1"]);
    const profile = await createRepositories(storage.db).projects.browserProfile(project.id);
    expect(profile?.partition).toBe(`persist:project-${project.id}`);
  });

  it("returns undefined for a missing row, also for tables with NOT NULL JSON columns", async () => {
    const storage = openStorage(join(dir, "missing.db"));
    const repos = createRepositories(storage.db);
    const p = await repos.projects.create({ name: "x" });
    expect(await repos.projects.get("missing")).toBeUndefined();
    expect(await repos.toolSettings.get(p.id)).toEqual({ enabled: [], disabled: [] });
    await repos.toolSettings.set(p.id, { enabled: ["db_query"], disabled: [] });
    expect(await repos.toolSettings.get(p.id)).toEqual({ enabled: ["db_query"], disabled: [] });
    storage.close();
  });

  it("assigns monotonically increasing seq to run events", async () => {
    const repos = createRepositories(storage.db);
    const project = await repos.projects.create({ name: "P" });
    const env = await repos.projects.addEnvironment({
      projectId: project.id,
      name: "L",
      baseUrl: "http://localhost",
      kind: "local",
      allowedDomains: [],
      credentialRefs: {},
      qaRecordPrefixes: [],
    });
    const run = await repos.runs.create({
      projectId: project.id,
      environmentId: env.id,
      providerConfigId: "mock",
      providerLabel: "Mock",
      goal: "g",
      scope: "standard",
      effectiveEnvironmentKind: "local",
    });
    expect(await repos.events.append(run.id, "a", { x: 1 })).toBe(1);
    expect(await repos.events.append(run.id, "b", { x: 2 })).toBe(2);
    const events = await repos.events.list(run.id);
    expect(events.map((e) => [e.seq, e.type, e.payload])).toEqual([
      [1, "a", { x: 1 }],
      [2, "b", { x: 2 }],
    ]);
    const detail = await repos.runs.detail(run.id);
    expect(detail?.project.name).toBe("P");
    expect((await repos.runs.unfinished()).map((r) => r.id)).toEqual([run.id]);
  });

  it("deletes a project with its runs and run data, and leaves other projects alone", async () => {
    const repos = createRepositories(storage.db);
    const make = async (name: string) => {
      const project = await repos.projects.create({ name });
      const env = await repos.projects.addEnvironment({
        projectId: project.id,
        name: "L",
        baseUrl: "http://localhost",
        kind: "local",
        allowedDomains: [],
        credentialRefs: {},
        qaRecordPrefixes: [],
      });
      const run = await repos.runs.create({
        projectId: project.id,
        environmentId: env.id,
        providerConfigId: "mock",
        providerLabel: "Mock",
        goal: "g",
        scope: "standard",
        effectiveEnvironmentKind: "local",
      });
      await repos.events.append(run.id, "a", {});
      await repos.memory.upsert({
        projectId: project.id,
        type: "navigation",
        key: "k",
        value: "v",
        confirmed: false,
        evidenceIds: [],
      });
      return { project, run };
    };
    const a = await make("A");
    const b = await make("B");
    // Deleting one chat removes its events and keeps the project.
    const extra = await repos.runs.create({
      projectId: a.project.id,
      environmentId: a.run.environmentId,
      providerConfigId: "mock",
      providerLabel: "Mock",
      goal: "Hi",
      scope: "standard",
      effectiveEnvironmentKind: "local",
    });
    await repos.events.append(extra.id, "a", {});
    await repos.runs.remove(extra.id);
    expect(await repos.runs.get(extra.id)).toBeUndefined();
    expect(await repos.events.list(extra.id)).toEqual([]);
    expect(await repos.projects.get(a.project.id)).toBeDefined();
    expect(await repos.projects.remove(a.project.id)).toEqual([a.run.id]);
    expect(await repos.projects.get(a.project.id)).toBeUndefined();
    expect(await repos.runs.get(a.run.id)).toBeUndefined();
    expect(await repos.events.list(a.run.id)).toEqual([]);
    expect(await repos.memory.list(a.project.id)).toEqual([]);
    expect(await repos.projects.remove(a.project.id)).toBeNull();
    // The other project is untouched.
    expect((await repos.projects.list()).map((p) => p.name)).toEqual(["B"]);
    expect(await repos.events.list(b.run.id)).toHaveLength(1);
    expect(await repos.memory.list(b.project.id)).toHaveLength(1);
  });

  it("keeps one hidden no-project space that lists leave out", async () => {
    const repos = createRepositories(storage.db);
    await repos.projects.ensureDefault();
    await repos.projects.ensureDefault();
    expect((await repos.projects.get(DEFAULT_PROJECT_ID))?.name).toBe("No project");
    expect(await repos.projects.browserProfile(DEFAULT_PROJECT_ID)).toBeDefined();
    const mine = await repos.projects.create({ name: "Mine" });
    expect((await repos.projects.list()).map((p) => p.id)).toEqual([mine.id]);
  });

  it("never writes provider secrets to SQLite", async () => {
    const repos = createRepositories(storage.db);
    const secret = "sk-test-SUPERSECRET-123456789";
    const creds = new EncryptedFileCredentialStore(join(dir, "creds.json"), {
      encrypt: async (s) => Buffer.from([...Buffer.from(s)].map((b) => b ^ 0x5a)),
      decrypt: async (b) => Buffer.from([...b].map((x) => x ^ 0x5a)).toString(),
    });
    await creds.set("provider.anthropic", secret);
    await repos.providers.upsert({
      displayName: "Anthropic",
      type: "anthropic",
      model: "claude-sonnet-5-5",
      apiKeyRef: "provider.anthropic",
      customHeaders: {},
      capabilityOverrides: {},
    });
    expect(await creds.get("provider.anthropic")).toBe(secret);
    storage.raw.exec("PRAGMA wal_checkpoint(FULL)");
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(dir, "app.db")).includes(Buffer.from(secret))).toBe(false);
    expect(readFileSync(join(dir, "creds.json"), "utf8").includes(secret)).toBe(false);
  });

  it("deletes a knowledge version with its sections; the previous version becomes current again", async () => {
    const repos = createRepositories(storage.db);
    const p = await repos.projects.create({ name: "K" });
    const doc = (id: string, version: number) => ({
      id,
      projectId: p.id,
      title: "Spec",
      source: "upload",
      mimeType: "text/markdown",
      version,
      approvalStatus: "approved",
      sha256: id,
    });
    await repos.knowledge.addDocument(doc("kd_1", 1), [{ ordinal: 1, heading: "Old", content: "old text" }]);
    await repos.knowledge.addDocument(doc("kd_2", 2), [{ ordinal: 1, heading: "New", content: "new text" }]);
    await repos.knowledge.markSuperseded("kd_1", "kd_2");
    expect((await repos.knowledge.activeSections(p.id)).map((s) => s.section.heading)).toEqual(["New"]);
    expect((await repos.knowledge.sections(["kd_1", "kd_2"])).map((s) => s.heading).sort()).toEqual([
      "New",
      "Old",
    ]);

    expect(await repos.knowledge.removeVersion(p.id, "kd_2")).toBe(true);
    expect((await repos.knowledge.documents(p.id)).map((d) => [d.id, d.supersededBy])).toEqual([
      ["kd_1", null],
    ]);
    expect((await repos.knowledge.activeSections(p.id)).map((s) => s.section.heading)).toEqual(["Old"]);
    expect(await repos.knowledge.sections(["kd_2"])).toEqual([]);
    // Another project's id, or an unknown one, deletes nothing.
    const other = await repos.projects.create({ name: "Other" });
    expect(await repos.knowledge.removeVersion(other.id, "kd_1")).toBe(false);
    expect(await repos.knowledge.removeVersion(p.id, "missing")).toBe(false);
    expect(await repos.knowledge.documents(p.id)).toHaveLength(1);
  });

  it("deletes a provider without touching runs that used it", async () => {
    const repos = createRepositories(storage.db);
    const prov = await repos.providers.upsert({
      displayName: "Old",
      type: "anthropic",
      model: "claude-opus-5-5",
      apiKeyRef: null,
      customHeaders: {},
      capabilityOverrides: {},
    });
    const p = await repos.projects.create({ name: "R" });
    const env = await repos.projects.addEnvironment({
      projectId: p.id,
      name: "Local",
      baseUrl: "http://127.0.0.1:4010",
      kind: "local",
      allowedDomains: [],
      credentialRefs: {},
      qaRecordPrefixes: [],
    });
    const run = await repos.runs.create({
      projectId: p.id,
      environmentId: env.id,
      providerConfigId: prov.id,
      providerLabel: "Old (claude-opus-5-5)",
      goal: "Test",
      scope: "standard",
      effectiveEnvironmentKind: "local",
    });
    await repos.providers.delete(prov.id);
    expect(await repos.providers.list()).toEqual([]);
    expect((await repos.runs.detail(run.id))?.providerLabel).toBe("Old (claude-opus-5-5)");
  });
});
