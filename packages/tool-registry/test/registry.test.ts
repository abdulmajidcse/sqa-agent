import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, ToolRegistry } from "../src";

const echo = defineTool({
  name: "browser_click",
  description: "Click an element",
  category: "browser",
  input: z.object({ elementId: z.string().regex(/^e\d+$/) }).strict(),
  output: z.object({ clicked: z.string() }),
  risk: "read",
  environments: "all",
  approval: "policy",
  enabledByDefault: true,
  mutating: false,
  audit: { category: "browser", recordsArguments: true },
  handler: async (i: { elementId: string }) => ({ clicked: i.elementId }),
});
const dbTool = defineTool({
  ...echo,
  name: "db_query",
  enabledByDefault: false,
  environments: ["local"] as const,
});

describe("tool registry", () => {
  const reg = new ToolRegistry<unknown>().registerAll([echo, dbTool]);
  const offered = new Set(reg.available("production").map((t) => t.name));

  it("rejects unknown tools", () => {
    expect(reg.validate({ id: "1", name: "shell_exec", arguments: {} }, offered)).toMatchObject({
      ok: false,
      error: /unknown tool/,
    });
  });
  it("rejects tools not offered in the run", () => {
    expect(
      reg.validate({ id: "1", name: "db_query", arguments: { elementId: "e1" } }, offered),
    ).toMatchObject({ ok: false });
  });
  it("rejects malformed arguments and extra keys", () => {
    expect(
      reg.validate({ id: "1", name: "browser_click", arguments: { elementId: "#login" } }, offered).ok,
    ).toBe(false);
    expect(
      reg.validate({ id: "1", name: "browser_click", arguments: { elementId: "e1", script: "x" } }, offered)
        .ok,
    ).toBe(false);
  });
  it("accepts valid calls", () => {
    expect(reg.validate({ id: "1", name: "browser_click", arguments: { elementId: "e1" } }, offered).ok).toBe(
      true,
    );
  });
  it("keeps disabled-by-default tools away unless enabled", () => {
    expect(reg.available("local").map((t) => t.name)).toEqual(["browser_click"]);
    expect(reg.available("local", { enabled: ["db_query"] }).map((t) => t.name)).toEqual([
      "browser_click",
      "db_query",
    ]);
    expect(reg.available("production", { enabled: ["db_query"] }).map((t) => t.name)).toEqual([
      "browser_click",
    ]);
  });
  it("produces JSON schema for the model", () => {
    const [def] = reg.definitionsForModel([echo]);
    expect(def!.inputSchema).toMatchObject({
      type: "object",
      required: ["elementId"],
      additionalProperties: false,
    });
  });
  it("validates handler output", async () => {
    const bad = defineTool({ ...echo, name: "bad_tool", handler: async () => ({ nope: 1 }) as never });
    await expect(reg.execute(bad, { elementId: "e1" }, {})).rejects.toThrow(/invalid output/);
  });
});
