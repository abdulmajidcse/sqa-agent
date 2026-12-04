import { describe, expect, it } from "vitest";
import { coversItem, extractChecklist, uncoveredItems } from "../src";

const brief = `# Section H

44 flows, 4 of them core.

### Funnels (regular)

- [ ] **H1. Sell through a landing page**
  - Do: Build a funnel and order through it.
  - Must be true: The order arrives in Orders.
- [ ] **H2. Offer more for buying more**
  - Do: Add a Buy 2 offer.
  - Must be true: The total matches the offer.

### Wholesale (core)

- [x] **H12. Take part of a sale back**
  - Must be true: The credit note is right.
- [ ] **H2. Offer more for buying more**
`;

describe("brief checklists", () => {
  it("reads a Markdown task list with ids, titles and the lines under each item, once per item", () => {
    const items = extractChecklist([brief]);
    expect(items.map((i) => i.id)).toEqual(["H1", "H2", "H12"]);
    expect(items[0]).toEqual({
      id: "H1",
      title: "Sell through a landing page",
      detail: "Do: Build a funnel and order through it. Must be true: The order arrives in Orders.",
    });
  });

  it("falls back to id-led list lines and headings, and ignores briefs without a list", () => {
    expect(
      extractChecklist(["1. TC-1: Sign in\n2. TC-2: Sign out\n## TC-3 Reset the password\n- plain note"]).map(
        (i) => `${i.id} ${i.title}`,
      ),
    ).toEqual(["TC-1 Sign in", "TC-2 Sign out", "TC-3 Reset the password"]);
    expect(extractChecklist(["complete qa"])).toEqual([]);
    expect(extractChecklist(["- [ ] one thing\n- [ ] another"])).toEqual([]);
  });

  it("matches cases by id or by most of the item's words, not by a different id", () => {
    const [h1, h2, h12] = extractChecklist([brief]);
    expect(coversItem(h1!, "H1 Landing page order")).toBe(true);
    expect(coversItem(h1!, "Sell through a landing page as a shopper")).toBe(true);
    expect(coversItem(h1!, "H12 Take part of a sale back")).toBe(false);
    expect(coversItem(h12!, "H1 Sell through a landing page")).toBe(false);
    expect(
      uncoveredItems([h1!, h2!, h12!], ["H2: buy more", "Partial refund (H12)"]).map((i) => i.id),
    ).toEqual(["H1"]);
  });
});
