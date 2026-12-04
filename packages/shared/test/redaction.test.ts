import { describe, expect, it } from "vitest";
import { REDACTED, Redactor } from "../src";

describe("redaction", () => {
  it("scrubs registered secret values anywhere in text", () => {
    const r = new Redactor();
    r.addSecret("Correct-Horse-9");
    expect(r.text("typed Correct-Horse-9 into field")).toBe(`typed ${REDACTED} into field`);
  });
  it("scrubs bearer tokens, API keys and AWS keys by pattern", () => {
    const r = new Redactor();
    expect(r.text("Authorization: Bearer abc.def.ghi")).not.toContain("abc.def");
    expect(r.text("key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV")).not.toContain("ABCDEFGHIJ");
    expect(r.text("AKIAABCDEFGHIJKLMNOP")).toBe(REDACTED);
  });
  it("redacts sensitive keys but keeps boolean flags", () => {
    const r = new Redactor();
    expect(
      r.value({
        password: "x1",
        otp: 123456,
        hasPassword: true,
        usedSecret: false,
        headers: { authorization: "Basic Zm9v", cookie: "sid=1" },
        name: "ok",
      }),
    ).toEqual({
      password: REDACTED,
      otp: REDACTED,
      hasPassword: true,
      usedSecret: false,
      headers: { authorization: REDACTED, cookie: REDACTED },
      name: "ok",
    });
  });
  it("ignores very short secrets to avoid over-redaction", () => {
    const r = new Redactor();
    r.addSecret("a");
    expect(r.text("a cat")).toBe("a cat");
  });
});

describe("redaction key matching", () => {
  it("does not redact token counts or unrelated keys", () => {
    const r = new Redactor();
    expect(r.value({ inputTokens: 5, outputTokens: 7, passed: true, tokenizer: "x" })).toEqual({
      inputTokens: 5,
      outputTokens: 7,
      passed: true,
      tokenizer: "x",
    });
    expect(r.value({ access_token: "abc", "x-api-key": "k", clientSecret: "s" })).toEqual({
      access_token: REDACTED,
      "x-api-key": REDACTED,
      clientSecret: REDACTED,
    });
  });
});
