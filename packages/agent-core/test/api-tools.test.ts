import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decide } from "@sqa/policy-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDefaultRegistry } from "../src/tools";
import { apiRisk, runReadOnlyQuery } from "../src/tools/api";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sqa-db-"));
  file = join(dir, "app.db");
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE orders (id TEXT, status TEXT); INSERT INTO orders VALUES ('A1','Pending'),('A2','Shipped'),('A3','Pending');",
  );
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("database tools", () => {
  it("runs a named query with typed parameters and caps rows", () => {
    const r = runReadOnlyQuery(
      "sqlite",
      file,
      "SELECT id FROM orders WHERE status = :status ORDER BY id",
      { status: "Pending" },
      1,
    );
    expect(r).toEqual({ rows: [{ id: "A1" }], truncated: true });
  });

  it("refuses anything but one SELECT, and the connection itself is read-only", () => {
    for (const sql of [
      "DELETE FROM orders",
      "SELECT 1; DELETE FROM orders",
      "PRAGMA writable_schema=1",
      "ATTACH 'x' AS y",
    ])
      expect(() => runReadOnlyQuery("sqlite", file, sql, {}, 10)).toThrow(/single SELECT/);
    // A CTE that tries to write still fails at the connection level.
    expect(() =>
      runReadOnlyQuery(
        "sqlite",
        file,
        "WITH x AS (SELECT 1) INSERT INTO orders SELECT 'A9','x' FROM x",
        {},
        10,
      ),
    ).toThrow(/readonly|read-only|attempt to write/i);
    const db = new DatabaseSync(file);
    expect((db.prepare("SELECT count(*) AS n FROM orders").get() as { n: number }).n).toBe(3);
    db.close();
  });

  it("does not support other kinds yet", () => {
    expect(() => runReadOnlyQuery("postgres", "x", "SELECT 1", {}, 10)).toThrow(/not supported/);
  });
});

describe("API and database tools are opt-in and policy-gated", () => {
  const reg = createDefaultRegistry();
  it("are not offered unless the project enables them", () => {
    const names = reg.available("local").map((t) => t.name);
    expect(names).not.toContain("api_request");
    expect(names).not.toContain("db_query");
    const enabled = reg.available("local", { enabled: ["api_request", "db_query"] }).map((t) => t.name);
    expect(enabled).toEqual(expect.arrayContaining(["api_request", "db_query"]));
  });

  it("treats only GET/HEAD as reads: production asks for writes and denies DELETE", () => {
    expect(apiRisk("GET")).toBe("read");
    expect(apiRisk("POST")).toBe("mutate");
    expect(apiRisk("DELETE")).toBe("destructive");
    const cfg = { environment: "production" as const, allowedDomains: ["api.example.test"] };
    const at = (method: string) =>
      decide({ tool: "api_request", risk: apiRisk(method), targetHost: "api.example.test" }, cfg).decision;
    expect(at("GET")).toBe("allow");
    expect(at("POST")).toBe("require_approval");
    expect(at("DELETE")).toBe("deny");
    expect(decide({ tool: "api_request", risk: "read", targetHost: "evil.example" }, cfg).decision).toBe(
      "deny",
    );
  });

  it("rejects raw SQL and unknown arguments in the schema", () => {
    const offered = new Set(["db_query"]);
    expect(
      reg.validate(
        { id: "1", name: "db_query", arguments: { source: "s", query: "q", sql: "DROP TABLE x" } },
        offered,
      ).ok,
    ).toBe(false);
  });
});
