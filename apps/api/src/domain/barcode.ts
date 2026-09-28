/**
 * Reads the PDF417 barcode on the back of a US/Canadian ID from a camera
 * frame or photo (ZXing, WebAssembly, loaded from node_modules; nothing is
 * downloaded). Horizontal and vertical cards, any quarter turn.
 *
 * Staged, cheapest first, stopping at the first good read:
 *   1. The picture as taken (ZXing also tries it turned).
 *   2. Crop to where ZXing saw a barcode it couldn't finish (or to the usual
 *      barcode areas of a horizontal/vertical card) and turn it upright.
 *   3. Sharpen.  4. Stretch 1.5× across the rows + sharpen (the step that
 *      made real phone frames of a Louisiana license read).  5. 1.25×.
 * A time limit keeps one frame from holding up the next.
 *
 * Nothing here logs what the barcode says. Only how it was read (turn,
 * clean-up step, time) is returned for troubleshooting.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { prepareZXingModule, readBarcodes, type ReaderOptions, type ReadResult } from "zxing-wasm/reader";
import { brightness, crop, decodeToGray, fitWithin, normalizeContrast, resizeVertical, rotate, sharpen, toImageData, type GrayImage, type Rotation } from "./idImage.js";

let ready: Promise<unknown> | null = null;
function load() {
  ready ??= (async () => {
    const require = createRequire(import.meta.url);
    const bytes = readFileSync(require.resolve("zxing-wasm/reader/zxing_reader.wasm"));
    const wasmBinary = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
  })();
  return ready;
}

export type Preprocessing = "ORIGINAL" | "SHARPEN" | "STRETCH_150" | "STRETCH_125";
export type CardOrientation = "HORIZONTAL" | "VERTICAL" | "UNKNOWN";

export type DecodeHit = { text: string; rotation: Rotation; preprocessing: Preprocessing; orientation: CardOrientation; ms: number };
export type DecodeMiss = {
  text: null; ms: number;
  /** For the on-screen guide: was a barcode seen at all, which way it runs, how big, how dark. */
  hint: { barcodeSeen: boolean; orientation: CardOrientation; size: number | null; dark: boolean };
};

/**
 * Where the barcode usually sits on the back of a card, as parts of a
 * card-sized picture. Only a shortcut when ZXing didn't locate it; tune here.
 */
export const SCAN_REGIONS = {
  horizontal: { x: 0.04, y: 0.42, width: 0.92, height: 0.53 },
  vertical: { x: 0.08, y: 0.2, width: 0.84, height: 0.72 },
} as const;

/** Total time one frame may take (ms). The phone sends the next frame after. */
export const FRAME_BUDGET_MS = 1800;

const OPTS: ReaderOptions = {
  formats: ["PDF417"], tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: false,
  maxNumberOfSymbols: 1, textMode: "Plain", returnErrors: true, binarizer: "LocalAverage",
};

/** Width ÷ height → which way a card or barcode runs. */
export function getCardOrientation(width: number, height: number): CardOrientation {
  if (!width || !height) return "UNKNOWN";
  const r = width / height;
  return r > 1.15 ? "HORIZONTAL" : r < 0.87 ? "VERTICAL" : "UNKNOWN";
}

const quarter = (deg: number) => ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as Rotation;

async function attempt(g: GrayImage, extra: ReaderOptions = {}) {
  const results = await readBarcodes(toImageData(g), { ...OPTS, ...extra });
  return { hit: results.find((r) => r.isValid && r.text) ?? null, seen: results.find((r) => !r.isValid) ?? null };
}

/** Bounding box of a barcode ZXing located, and which way its rows run. */
function located(r: ReadResult) {
  const p = r.position;
  const xs = [p.topLeft.x, p.topRight.x, p.bottomRight.x, p.bottomLeft.x], ys = [p.topLeft.y, p.topRight.y, p.bottomRight.y, p.bottomLeft.y];
  const box = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  // The top edge's direction says whether the rows run across or up/down.
  const dx = p.topRight.x - p.topLeft.x, dy = p.topRight.y - p.topLeft.y;
  const upright: Rotation = Math.abs(dy) > Math.abs(dx) ? 90 : 0;
  return box.width > 8 && box.height > 8 ? { box, upright } : null;
}

/** Reads the barcode and says how. */
export async function decodeIdBarcode(image: Uint8Array): Promise<DecodeHit | DecodeMiss> {
  const t0 = Date.now();
  await load();
  const g0 = decodeToGray(image);
  const miss = (seen: { box: { width: number; height: number }; upright: Rotation } | null, g: GrayImage | null): DecodeMiss => {
    debugKeep(image);
    return {
      text: null, ms: Date.now() - t0,
      hint: {
        barcodeSeen: !!seen,
        orientation: seen ? (seen.upright === 90 ? "VERTICAL" : "HORIZONTAL") : "UNKNOWN",
        size: seen && g ? Math.round((Math.max(seen.box.width, seen.box.height) / Math.max(g.width, g.height)) * 100) / 100 : null,
        dark: g ? brightness(g) < 55 : false,
      },
    };
  };
  if (!g0) return miss(null, null);
  const g = fitWithin(g0, 2400);
  /** `found`: the barcode's turn in the picture ZXing read; `turned`: how much we turned that picture first. */
  const done = (hit: ReadResult, turned: Rotation, preprocessing: Preprocessing): DecodeHit => {
    const rotation = quarter(hit.orientation - turned);
    return { text: hit.text, rotation, preprocessing, orientation: rotation % 180 ? "VERTICAL" : "HORIZONTAL", ms: Date.now() - t0 };
  };

  // 1) As taken. ZXing turns it too; big frames may be scaled down here.
  const first = await attempt(g, { tryDownscale: true });
  if (first.hit) return done(first.hit, 0, "ORIGINAL");

  // 2) Where to look: the barcode ZXing saw but couldn't finish, or the usual areas.
  const seen = first.seen ? located(first.seen) : null;
  type Target = { img: GrayImage; turn: Rotation };
  const targets: Target[] = [];
  if (seen) {
    // Just the barcode (smaller, faster), and the whole frame, both turned so the rows run across.
    const m = 0.15 * Math.max(seen.box.width, seen.box.height);
    targets.push({ img: rotate(crop(g, { x: seen.box.x - m, y: seen.box.y - m, width: seen.box.width + 2 * m, height: seen.box.height + 2 * m }), seen.upright), turn: seen.upright });
    targets.push({ img: rotate(g, seen.upright), turn: seen.upright });
    // Upside down reads differently at the edge of readability; last resort.
    const flip = ((seen.upright + 180) % 360) as Rotation;
    targets.push({ img: rotate(targets[0]!.img, 180), turn: flip });
  } else {
    const orient = getCardOrientation(g.width, g.height);
    const regions = orient === "VERTICAL" ? [SCAN_REGIONS.vertical, SCAN_REGIONS.horizontal] : [SCAN_REGIONS.horizontal, SCAN_REGIONS.vertical];
    for (const r of regions) {
      const c = crop(g, { x: r.x * g.width, y: r.y * g.height, width: r.width * g.width, height: r.height * g.height });
      const hit = (await attempt(c)).hit;
      if (hit) return done(hit, 0, "ORIGINAL");
    }
    // Unknown way round: clean up both upright (0°) and turned (90°). 180/270 read the same after ZXing's own turn.
    targets.push({ img: g, turn: 0 }, { img: rotate(g, 90), turn: 90 });
  }
  if (seen) {
    const hit = (await attempt(targets[0]!.img)).hit;
    if (hit) return done(hit, targets[0]!.turn, "ORIGINAL");
  }

  // 3–5) Clean-up steps, one at a time, each tried on every target before the next.
  const steps: [Preprocessing, (x: GrayImage) => GrayImage][] = [
    ["SHARPEN", (x) => normalizeContrast(sharpen(x))],
    ["STRETCH_150", (x) => normalizeContrast(sharpen(resizeVertical(x, 1.5)))],
    ["STRETCH_125", (x) => normalizeContrast(sharpen(resizeVertical(x, 1.25)))],
  ];
  for (const [name, fn] of steps) {
    for (const t of targets) {
      if (Date.now() - t0 > FRAME_BUDGET_MS) return miss(seen, g);
      // Sharpening alone doesn't depend on the turn; do it once per picture.
      if (name === "SHARPEN" && !seen && t !== targets[0]) continue;
      const hit = (await attempt(fn(t.img))).hit;
      if (hit) return done(hit, t.turn, name);
    }
  }
  return miss(seen, g);
}

/** The AAMVA text from an ID's barcode, or null if none could be read. */
export async function readIdBarcode(image: Uint8Array): Promise<string | null> {
  const r = await decodeIdBarcode(image);
  return r.text;
}

/**
 * Troubleshooting only: ID_SCANNER_DEBUG=true keeps the last 12 frames that
 * couldn't be read in data/scan-debug. These are ID pictures, so it never
 * runs when NODE_ENV=production, and the folder should be deleted after.
 */
export const scanDebugOn = () =>
  process.env.NODE_ENV !== "production" && (process.env.ID_SCANNER_DEBUG === "true" || process.env.ONEPMS_SCAN_DEBUG === "1");

function debugKeep(image: Uint8Array) {
  if (!scanDebugOn()) return;
  const dir = join(process.env.ONEPMS_DATA_DIR ?? "data", "scan-debug");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${Date.now()}.jpg`), image);
  const files = readdirSync(dir).map((f) => join(dir, f)).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
  for (const f of files.slice(0, Math.max(0, files.length - 12))) unlinkSync(f);
}
