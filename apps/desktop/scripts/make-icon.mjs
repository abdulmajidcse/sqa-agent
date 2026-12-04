// Draws the app icon (build/icon.png, 1024×1024) with no image tools beyond pngjs: an indigo rounded square, a
// white magnifier, and a check mark inside the lens. electron-builder derives the .icns/.ico from it.
// Run: node scripts/make-icon.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(join(import.meta.dirname, "../../../packages/evidence-service/package.json"));
const { PNG } = require("pngjs");

const S = 1024;
const SS = 4; // supersampling per axis, for smooth edges
const png = new PNG({ width: S, height: S });

// macOS icon grid: the shape is 824px with a ~185px corner radius, centred.
const box = { x0: 100, y0: 100, x1: 924, y1: 924, r: 185 };
const top = [99, 102, 241]; // indigo-500
const bottom = [67, 56, 202]; // indigo-700
const lens = { cx: 448, cy: 448, rOut: 228, rIn: 176 };
const handle = { ax: 610, ay: 610, bx: 790, by: 790, w: 52 };
const check = [
  [356, 452],
  [424, 520],
  [552, 384],
];
const checkW = 30;

function inRoundedRect(x, y) {
  const { x0, y0, x1, y1, r } = box;
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function white(x, y) {
  const d = Math.hypot(x - lens.cx, y - lens.cy);
  if (d <= lens.rOut && d >= lens.rIn) return true;
  if (distToSegment(x, y, handle.ax, handle.ay, handle.bx, handle.by) <= handle.w) return true;
  for (let i = 0; i < check.length - 1; i++)
    if (distToSegment(x, y, ...check[i], ...check[i + 1]) <= checkW) return true;
  return false;
}

for (let y = 0; y < S; y++)
  for (let x = 0; x < S; x++) {
    let cover = 0;
    let ink = 0;
    for (let sy = 0; sy < SS; sy++)
      for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS;
        const py = y + (sy + 0.5) / SS;
        if (!inRoundedRect(px, py)) continue;
        cover++;
        if (white(px, py)) ink++;
      }
    const i = (y * S + x) * 4;
    const t = (y - box.y0) / (box.y1 - box.y0);
    const bg = top.map((c, k) => c + (bottom[k] - c) * Math.min(1, Math.max(0, t)));
    const f = cover ? ink / cover : 0;
    png.data[i] = Math.round(bg[0] * (1 - f) + 255 * f);
    png.data[i + 1] = Math.round(bg[1] * (1 - f) + 255 * f);
    png.data[i + 2] = Math.round(bg[2] * (1 - f) + 255 * f);
    png.data[i + 3] = Math.round((cover / (SS * SS)) * 255);
  }

const out = join(import.meta.dirname, "../build");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "icon.png"), PNG.sync.write(png));
console.log("wrote build/icon.png");
