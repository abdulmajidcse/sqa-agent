import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "@sqa/shared";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

export interface VisualResult {
  /** "baseline_created" on first capture; afterwards "match" or "changed" against the stored baseline. */
  outcome: "baseline_created" | "match" | "changed" | "size_changed";
  diffPixels: number;
  diffRatio: number;
  width: number;
  height: number;
  /** PNG highlighting changed pixels (only when changed). */
  diffPng?: Buffer;
}

/**
 * Visual baselines per project, keyed by a caller-chosen name (e.g. page path + viewport). Baselines are only created
 * or replaced explicitly; a comparison never overwrites one. Screenshots are already masked for sensitive fields.
 */
export class VisualBaselines {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private file(key: string) {
    // Keys are hashed so no caller-provided text becomes part of a path.
    return join(this.dir, `${sha256(key).slice(0, 32)}.png`);
  }

  has(key: string) {
    return existsSync(this.file(key));
  }

  accept(key: string, png: Buffer) {
    writeFileSync(this.file(key), png);
  }

  /** Hash of the stored baseline, to tell whether a given screenshot is the current baseline. */
  hash(key: string): string | null {
    return this.has(key) ? sha256(readFileSync(this.file(key))) : null;
  }

  /** Compares against the baseline, creating it when none exists. `threshold` is pixelmatch's per-pixel sensitivity. */
  compare(key: string, png: Buffer, opts: { threshold?: number; tolerance?: number } = {}): VisualResult {
    const current = PNG.sync.read(png);
    if (!this.has(key)) {
      this.accept(key, png);
      return {
        outcome: "baseline_created",
        diffPixels: 0,
        diffRatio: 0,
        width: current.width,
        height: current.height,
      };
    }
    const base = PNG.sync.read(readFileSync(this.file(key)));
    if (base.width !== current.width || base.height !== current.height)
      return {
        outcome: "size_changed",
        diffPixels: current.width * current.height,
        diffRatio: 1,
        width: current.width,
        height: current.height,
      };
    const diff = new PNG({ width: current.width, height: current.height });
    const diffPixels = pixelmatch(base.data, current.data, diff.data, current.width, current.height, {
      threshold: opts.threshold ?? 0.1,
    });
    const diffRatio = diffPixels / (current.width * current.height);
    const changed = diffRatio > (opts.tolerance ?? 0.001);
    return {
      outcome: changed ? "changed" : "match",
      diffPixels,
      diffRatio,
      width: current.width,
      height: current.height,
      diffPng: changed ? PNG.sync.write(diff) : undefined,
    };
  }
}
