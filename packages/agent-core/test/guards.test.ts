import { describe, expect, it } from "vitest";
import { actionKey, LoopDetector, StateMachine } from "../src";

describe("loop detection", () => {
  it("stops repeating an identical action", () => {
    const d = new LoopDetector(3);
    const k = actionKey("browser_click", { elementId: "e1" }, "http://x/a");
    for (let i = 0; i < 3; i++) {
      expect(d.check(k)).toBeUndefined();
      d.record(k);
    }
    expect(d.check(k)).toMatch(/already attempted 3 times/);
  });
  it("detects A-B cycles", () => {
    const d = new LoopDetector(10);
    const a = actionKey("browser_click", { elementId: "e1" }, "u");
    const b = actionKey("browser_back", {}, "u2");
    for (let i = 0; i < 2; i++) {
      d.record(a);
      d.record(b);
    }
    d.record(a);
    expect(d.check(b)).toMatch(/cycle of 2/);
  });
  it("resets on progress", () => {
    const d = new LoopDetector(1);
    const k = actionKey("x", {}, "u");
    d.record(k);
    expect(d.check(k)).toBeDefined();
    d.progress();
    expect(d.check(k)).toBeUndefined();
  });
  it("normalizes argument key order", () => {
    expect(actionKey("t", { a: 1, b: 2 }, "u")).toBe(actionKey("t", { b: 2, a: 1 }, "u"));
  });
});

describe("state machine", () => {
  it("rejects invalid transitions and allows forced cancellation", () => {
    const m = new StateMachine();
    expect(() => m.to("EXECUTING")).toThrow(/invalid/);
    m.to("UNDERSTANDING_GOAL");
    m.force("CANCELLED");
    expect(m.terminal).toBe(true);
    expect(() => m.to("EXECUTING")).toThrow();
  });
});

describe("one-time codes typed in chat", () => {
  it("takes a bare code or the single 4–8 digit number in a sentence, and nothing ambiguous", async () => {
    const { codeInMessage } = await import("../src");
    expect(codeInMessage("482913")).toBe("482913");
    expect(codeInMessage(" AB-1234 ")).toBe("AB-1234");
    expect(codeInMessage("the code is 482913, thanks")).toBe("482913");
    expect(codeInMessage("use 1234 or 5678")).toBeUndefined();
    expect(codeInMessage("I can't get the code")).toBeUndefined();
    expect(codeInMessage("hello")).toBeUndefined();
  });
});
