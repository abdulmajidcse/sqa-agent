import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VisualBaselines } from "../src";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sqa-visual-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function png(width: number, height: number, paint?: (x: number, y: number) => boolean) {
  const p = new PNG({ width, height });
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const on = paint?.(x, y) ?? false;
      p.data[i] = on ? 0 : 255;
      p.data[i + 1] = on ? 0 : 255;
      p.data[i + 2] = on ? 0 : 255;
      p.data[i + 3] = 255;
    }
  return PNG.sync.write(p);
}

describe("visual baselines", () => {
  it("creates a baseline first, then matches, detects changes and size changes without overwriting", () => {
    const b = new VisualBaselines(dir);
    const plain = png(50, 50);
    expect(b.compare("orders|/orders|desktop", plain).outcome).toBe("baseline_created");
    expect(b.compare("orders|/orders|desktop", plain)).toMatchObject({ outcome: "match", diffPixels: 0 });
    const changed = b.compare(
      "orders|/orders|desktop",
      png(50, 50, (x, y) => x < 10 && y < 10),
    );
    expect(changed.outcome).toBe("changed");
    expect(changed.diffPixels).toBe(100);
    expect(changed.diffPng?.subarray(1, 4).toString()).toBe("PNG");
    // A comparison never replaces the baseline.
    expect(b.compare("orders|/orders|desktop", plain).outcome).toBe("match");
    expect(b.compare("orders|/orders|desktop", png(60, 50)).outcome).toBe("size_changed");
    // Small differences under the tolerance count as a match.
    expect(
      b.compare(
        "orders|/orders|desktop",
        png(50, 50, (x, y) => x === 0 && y === 0),
        { tolerance: 0.01 },
      ).outcome,
    ).toBe("match");
  });

  it("never uses caller text in file names", () => {
    const b = new VisualBaselines(dir);
    b.compare("../../etc/passwd", png(4, 4));
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{32}\.png$/);
  });
});
