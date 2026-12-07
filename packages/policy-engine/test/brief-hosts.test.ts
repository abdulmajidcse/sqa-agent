import { describe, expect, it } from "vitest";
import { briefTarget, briefUrls, hostAllowed, repoint } from "../src";

describe("hosts a brief names", () => {
  it("allows every http(s) host in the message and its files; the first is the start, the kind the strictest", () => {
    const t = briefTarget([
      "Test the merchant at http://a.localhost/login and the shop at http://shop1.b.localhost.",
      "Brief file: also see https://shop1.b.localhost/cart, then ftp://ignored.example",
    ])!;
    expect(t.baseUrl).toBe("http://a.localhost/login");
    expect(t.allowedDomains).toEqual(["a.localhost", "shop1.b.localhost"]);
    expect(t.kind).toBe("local");
    expect(hostAllowed("a.localhost", t.allowedDomains)).toBe(true);
    expect(hostAllowed("shop1.b.localhost", t.allowedDomains)).toBe(true);
    // A production host among them makes the environment production-like.
    expect(briefTarget(["http://a.localhost and https://shop.example.com"])!.kind).toBe("unknown");
  });

  it("re-pointing merges the new brief's hosts into the list and never widens to every site", () => {
    const merged = repoint(
      { baseUrl: "http://a.localhost/", allowedDomains: ["a.localhost", "*"] },
      briefTarget(["now http://shop1.b.localhost/x"])!,
    );
    expect(merged.baseUrl).toBe("http://shop1.b.localhost/x");
    expect(merged.allowedDomains).toEqual(["a.localhost", "shop1.b.localhost"]);
    expect(merged.kind).toBe("local");
  });

  it("keeps trailing punctuation and markdown emphasis out of addresses", () => {
    expect(briefUrls(["Open **http://a.localhost/x**, then (http://b.localhost)."])).toEqual([
      "http://a.localhost/x",
      "http://b.localhost/",
    ]);
  });

  it("a host met only while browsing is still not allowed", () => {
    const t = briefTarget(["Test http://a.localhost and http://shop1.b.localhost"])!;
    // e.g. a link on the page to a payment provider or a sibling the brief did not name.
    expect(hostAllowed("pay.example.com", t.allowedDomains)).toBe(false);
    expect(hostAllowed("shop2.b.localhost", t.allowedDomains)).toBe(false);
    expect(hostAllowed("b.localhost", t.allowedDomains)).toBe(false);
  });
});
