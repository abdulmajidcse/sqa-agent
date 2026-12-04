import { describe, expect, it } from "vitest";
import { addressToUrl } from "../src/main/address";

const g = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;

describe("addressToUrl", () => {
  it("opens addresses, adding a scheme when missing", () => {
    expect(addressToUrl("example.com")).toBe("https://example.com/");
    expect(addressToUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(addressToUrl("localhost:5173/login")).toBe("http://localhost:5173/login");
    expect(addressToUrl("127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
  });
  it("searches Google for anything that isn't an address", () => {
    expect(addressToUrl("checkout bug")).toBe(g("checkout bug"));
    expect(addressToUrl("playwright")).toBe(g("playwright"));
    expect(addressToUrl("javascript:alert(1)")).toBe(g("javascript:alert(1)"));
    expect(addressToUrl("file:///etc/passwd")).toBe(g("file:///etc/passwd"));
  });
  it("rejects empty input", () => {
    expect(() => addressToUrl("  ")).toThrow();
  });
});
