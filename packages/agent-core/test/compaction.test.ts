import type { AgentMessage } from "@sqa/shared";
import { describe, expect, it } from "vitest";
import { compactHistory } from "../src";

const turn = (i: number): AgentMessage[] => [
  {
    role: "assistant",
    text: `step ${i}`,
    toolCalls: [{ id: `c${i}`, name: "browser_click", arguments: { elementId: `e${i}` } }],
  },
  {
    role: "tool",
    results: [{ callId: `c${i}`, name: "browser_click", ok: true, output: { pad: "x".repeat(1000) } }],
  },
];

describe("history compaction", () => {
  const history: AgentMessage[] = [
    {
      role: "user",
      content: "Test checkout",
      attachments: [{ kind: "text", name: "spec.md", mediaType: "text/markdown", text: "rules" }],
    },
    ...turn(1),
    {
      role: "user",
      content: "The user sent a message: also check coupons",
      attachments: [{ kind: "text", name: "c.md", mediaType: "text/markdown", text: "c" }],
    },
    ...Array.from({ length: 30 }, (_, i) => turn(i + 2)).flat(),
  ];

  it("leaves short histories alone", () => {
    expect(compactHistory(history, { maxChars: 1_000_000, keepChars: 1000, runState: "s" })).toBeUndefined();
  });

  it("keeps the goal, notes what happened, and keeps a tail that starts with a tool call", () => {
    const out = compactHistory(history, { maxChars: 10_000, keepChars: 5_000, runState: "PLAN-STATE" })!;
    expect(out[0]).toBe(history[0]);
    const note = out[1] as Extract<AgentMessage, { role: "user" }>;
    expect(note.content).toContain("PLAN-STATE");
    expect(note.content).toContain("also check coupons");
    expect(note.attachments?.map((a) => a.name)).toEqual(["c.md"]);
    expect(out[2]!.role).toBe("assistant");
    expect(out.length).toBeLessThan(history.length);
    expect(out.at(-1)).toBe(history.at(-1));
  });
});
