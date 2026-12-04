import { describe, expect, it } from "vitest";
import { Bm25Index, splitSections } from "../src";

describe("knowledge retrieval", () => {
  it("splits markdown into heading sections", () => {
    const s = splitSections(
      "# Orders\nIntro\n## Cancellation\nOrders can be cancelled while Pending.\n## Refunds\nRefunds need approval.",
      "Doc",
    );
    expect(s.map((x) => x.heading)).toEqual(["Orders", "Cancellation", "Refunds"]);
  });
  it("ranks relevant sections first", () => {
    const idx = new Bm25Index([
      { id: "a", text: "Refunds require finance approval within 7 days" },
      { id: "b", text: "An order moves from Pending to Confirmed after payment" },
      { id: "c", text: "Login requires a one-time code" },
    ]);
    expect(idx.search("order status confirmed", 2)[0]!.id).toBe("b");
    expect(idx.search("refund approval", 1)[0]!.id).toBe("a");
    expect(idx.search("unrelated xyz", 3)).toEqual([]);
  });
});
