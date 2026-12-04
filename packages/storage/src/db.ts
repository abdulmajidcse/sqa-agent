import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { drizzle, type SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import { MIGRATIONS } from "./migrations.generated";
import * as schema from "./schema";

export type AppDatabase = SqliteRemoteDatabase<typeof schema>;

export interface Storage {
  db: AppDatabase;
  raw: DatabaseSync;
  close(): void;
}

/**
 * Drizzle over Node's built-in `node:sqlite` through the sqlite-proxy driver. Calls are synchronous underneath,
 * so a single connection serializes all writes, which is what the append-only event log relies on.
 */
export function openStorage(path: string): Storage {
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(raw);
  const db = drizzle(
    async (sqlText, params, method) => {
      const stmt = raw.prepare(sqlText);
      const args = params as SQLInputValue[];
      if (method === "run") {
        stmt.run(...args);
        return { rows: [] };
      }
      stmt.setReturnArrays(true);
      if (method === "get") {
        // No row must map to `undefined`; an empty array would be read as a row of NULLs (and JSON-parsed).
        const row = stmt.get(...args) as unknown as unknown[] | undefined;
        return { rows: row } as unknown as { rows: unknown[] };
      }
      return { rows: stmt.all(...args) as unknown as unknown[][] };
    },
    async (queries) => {
      raw.exec("BEGIN");
      try {
        const results = queries.map((q) => {
          const stmt = raw.prepare(q.sql);
          const args = q.params as SQLInputValue[];
          if (q.method === "run") {
            stmt.run(...args);
            return { rows: [] };
          }
          stmt.setReturnArrays(true);
          return {
            rows: (q.method === "get" ? stmt.get(...args) : stmt.all(...args)) as unknown as unknown[],
          };
        });
        raw.exec("COMMIT");
        return results;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
    { schema },
  );
  return { db, raw, close: () => raw.close() };
}

function migrate(raw: DatabaseSync): void {
  raw.exec(
    "CREATE TABLE IF NOT EXISTS __migrations (tag TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
  );
  const applied = new Set(
    (raw.prepare("SELECT tag FROM __migrations").all() as { tag: string }[]).map((r) => r.tag),
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.tag)) continue;
    raw.exec("BEGIN");
    try {
      for (const statement of migration.statements) raw.exec(statement);
      raw.prepare("INSERT INTO __migrations (tag) VALUES (?)").run(migration.tag);
      raw.exec("COMMIT");
    } catch (error) {
      raw.exec("ROLLBACK");
      throw new Error(`migration ${migration.tag} failed: ${(error as Error).message}`);
    }
  }
}

export function appliedMigrations(raw: DatabaseSync): string[] {
  return (raw.prepare("SELECT tag FROM __migrations ORDER BY tag").all() as { tag: string }[]).map(
    (r) => r.tag,
  );
}
