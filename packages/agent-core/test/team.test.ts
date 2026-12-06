import type { AgentMessage } from "@sqa/shared";
import { describe, expect, it } from "vitest";
import { createTeamRouter, HANDOFF, ownerOf, owns, roleFromHistory, teamContext } from "../src/team";

describe("QA team roles", () => {
  it("gives verdicts and finishing only to the reviewer, and planning to the planner", () => {
    expect(owns("reviewer", "test_record_result")).toBe(true);
    expect(owns("executor", "test_record_result")).toBe(false);
    expect(owns("planner", "test_record_result")).toBe(false);
    expect(ownerOf("control_complete")).toBe("reviewer");
    expect(ownerOf("test_create_suite")).toBe("planner");
    expect(ownerOf("file_upload")).toBe("executor");
    expect(owns("reviewer", "browser_click")).toBe(false);
    for (const r of ["planner", "executor", "reviewer"] as const) expect(owns(r, HANDOFF)).toBe(true);
  });

  it("lists only offered tools in the run state", () => {
    const ctx = teamContext("executor", ["browser_click", "test_record_result", "file_upload"]);
    expect(ctx.tools).toEqual(["browser_click", "file_upload"]);
    expect(ctx.team.find((m) => m.role === "reviewer")!.tools).toEqual(["test_record_result"]);
  });
});

describe("QA team router (LangGraph)", () => {
  const router = createTeamRouter();
  const plan = (cases: number, open: number) => ({ cases, open });

  it("follows a handoff", async () => {
    expect(
      await router.next("planner", {
        handoff: { to: "executor", note: "start with case_1" },
        plan: plan(2, 2),
      }),
    ).toBe("executor");
    expect(
      await router.next("reviewer", { handoff: { to: "planner", note: "coverage gap" }, plan: plan(2, 0) }),
    ).toBe("planner");
  });

  it("keeps the turn without a handoff, except where the member cannot go on", async () => {
    expect(await router.next("planner", { plan: plan(0, 0) })).toBe("planner");
    expect(await router.next("executor", { plan: plan(3, 1) })).toBe("executor");
    // Nothing to execute: back to planning. Everything has a result: only the reviewer can finish.
    expect(await router.next("executor", { plan: plan(0, 0) })).toBe("planner");
    expect(await router.next("executor", { plan: plan(3, 0) })).toBe("reviewer");
    expect(await router.next("reviewer", { plan: plan(0, 0) })).toBe("planner");
  });
});

describe("resuming a team run", () => {
  it("gives the turn to the newest handoff's target, else the newest member, else the planner", () => {
    const handoff: AgentMessage = {
      role: "assistant",
      agent: "executor",
      toolCalls: [{ id: "h", name: HANDOFF, arguments: { to: "reviewer", note: "case_1 done" } }],
    };
    expect(roleFromHistory([{ role: "user", content: "go" }])).toBe("planner");
    expect(roleFromHistory([{ role: "user", content: "go" }, handoff])).toBe("reviewer");
    expect(
      roleFromHistory([
        handoff,
        { role: "tool", results: [] },
        { role: "assistant", agent: "reviewer", text: "checking" },
      ]),
    ).toBe("reviewer");
    expect(roleFromHistory([{ role: "assistant", agent: "executor", text: "working" }])).toBe("executor");
  });
});
