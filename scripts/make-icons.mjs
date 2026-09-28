// Draws the OnePMS app icons (blue rounded square with "1P") as PNGs for the installable app.
// Run: node scripts/make-icons.mjs   (writes apps/web/public/icons/*.png)
import { createRequire } from "node:module";
const { PNG } = createRequire(import.meta.url)("pngjs");
import { mkdirSync, writeFileSync } from "node:fs";

// 5x7 pixel letters.
const GLYPH = {
  "1": ["..#..", ".##..", "#.#..", "..#..", "..#..", "..#..", "#####"],
  P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
};
const BLUE = [37, 99, 235], WHITE = [255, 255, 255];

function icon(size, { maskable = false } = {}) {
  const png = new PNG({ width: size, height: size });
  const r = maskable ? 0 : size * 0.22; // maskable icons fill the square; the OS rounds them
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = (y * size + x) * 4;
    const cx = Math.min(x, size - 1 - x), cy = Math.min(y, size - 1 - y);
    const inside = cx >= r || cy >= r || (r - cx) ** 2 + (r - cy) ** 2 <= r * r;
    png.data[i] = BLUE[0]; png.data[i + 1] = BLUE[1]; png.data[i + 2] = BLUE[2]; png.data[i + 3] = inside ? 255 : 0;
  }
  // "1P": 5 + 2 gap + 5 = 12 cells wide, 7 tall; keep it inside the maskable safe zone.
  const cell = Math.floor((size * (maskable ? 0.5 : 0.6)) / 12);
  const w = cell * 12, h = cell * 7;
  const ox = Math.floor((size - w) / 2), oy = Math.floor((size - h) / 2);
  [["1", 0], ["P", 7]].forEach(([ch, col]) => GLYPH[ch].forEach((row, gy) => [...row].forEach((c, gx) => {
    if (c !== "#") return;
    for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
      const px = ox + (col + gx) * cell + x, py = oy + gy * cell + y, i = (py * size + px) * 4;
      png.data[i] = WHITE[0]; png.data[i + 1] = WHITE[1]; png.data[i + 2] = WHITE[2]; png.data[i + 3] = 255;
    }
  })));
  return PNG.sync.write(png);
}

const dir = new URL("../apps/web/public/icons/", import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL("icon-192.png", dir), icon(192));
writeFileSync(new URL("icon-512.png", dir), icon(512));
writeFileSync(new URL("maskable-512.png", dir), icon(512, { maskable: true }));
writeFileSync(new URL("apple-touch-icon.png", dir), icon(180, { maskable: true }));
console.log("icons written");
