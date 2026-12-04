import { describe, expect, it } from "vitest";
import { attentionNotice } from "../src/main/attention";

describe("attention notifications", () => {
  it("names what the agent needs and the chat it is in", () => {
    expect(
      attentionNotice("Test the store page", {
        kind: "input",
        request: { id: "u1", kind: "credentials", prompt: "Sign in to the admin" },
      }),
    ).toEqual({
      title: "The agent needs sign-in details",
      body: "Sign in to the admin — Test the store page",
    });
    expect(
      attentionNotice("Orders", {
        kind: "approval",
        request: {
          id: "a1",
          tool: "browser_click",
          requestedAction: "Click Delete order",
          targetDomain: "shop.example.test",
          targetRecord: null,
          environment: "staging",
          expectedEffect: "deletes",
          risk: "destructive",
          reason: "r",
        },
      }),
    ).toEqual({ title: "Approval needed", body: "Click Delete order on shop.example.test — Orders" });
    expect(attentionNotice("Orders", { kind: "dialog", type: "print", message: "x" })?.title).toBe(
      "The page tried to print",
    );
  });

  it("says when a chat ends, but not when the user cancelled it, and clips long text", () => {
    expect(attentionNotice("Orders", { kind: "ended", state: "COMPLETED" })).toEqual({
      title: "Chat finished",
      body: "Orders",
    });
    expect(attentionNotice("Orders", { kind: "ended", state: "FAILED" })?.title).toBe("Chat stopped");
    expect(attentionNotice("Orders", { kind: "ended", state: "CANCELLED" })).toBeNull();
    const n = attentionNotice("g".repeat(200), {
      kind: "input",
      request: { id: "u", kind: "x", prompt: "p".repeat(400) },
    });
    expect(n!.title).toBe("The agent needs you");
    expect(n!.body.length).toBeLessThan(240);
  });
});
