/**
 * Small picture tools used to read ID barcodes from camera frames:
 * grayscale, crop, rotate (quarter turns), stretch, sharpen and contrast.
 * Everything works on a grayscale image (0–255 per pixel).
 */
import jpeg from "jpeg-js";
import { PNG } from "pngjs";

export type GrayImage = { width: number; height: number; data: Float32Array };
export type Rotation = 0 | 90 | 180 | 270;

/** JPEG or PNG bytes → grayscale. Null if the file can't be read. */
export function decodeToGray(bytes: Uint8Array): GrayImage | null {
  try {
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
    const img = isPng ? PNG.sync.read(Buffer.from(bytes)) : jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 256 });
    return grayscale({ width: img.width, height: img.height, data: img.data as Uint8Array });
  } catch { return null; }
}

/** RGBA → grayscale (luma). */
export function grayscale(rgba: { width: number; height: number; data: ArrayLike<number> }): GrayImage {
  const data = new Float32Array(rgba.width * rgba.height);
  for (let i = 0; i < data.length; i++) data[i] = 0.299 * rgba.data[i * 4]! + 0.587 * rgba.data[i * 4 + 1]! + 0.114 * rgba.data[i * 4 + 2]!;
  return { width: rgba.width, height: rgba.height, data };
}

/** Bilinear resize; kx and ky can differ (stretch in one direction). */
export function resize(g: GrayImage, kx: number, ky: number): GrayImage {
  const width = Math.max(1, Math.round(g.width * kx)), height = Math.max(1, Math.round(g.height * ky));
  const data = new Float32Array(width * height);
  const maxX = g.width - 1.001, maxY = g.height - 1.001;
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, Math.min(maxY, y / ky)), y0 = Math.floor(sy), fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, Math.min(maxX, x / kx)), x0 = Math.floor(sx), fx = sx - x0, i = y0 * g.width + x0;
      const i1 = Math.min(i + 1, g.data.length - 1), i2 = Math.min(i + g.width, g.data.length - 1), i3 = Math.min(i + g.width + 1, g.data.length - 1);
      data[y * width + x] = g.data[i]! * (1 - fx) * (1 - fy) + g.data[i1]! * fx * (1 - fy) + g.data[i2]! * (1 - fx) * fy + g.data[i3]! * fx * fy;
    }
  }
  return { width, height, data };
}

/** Makes the picture taller: a PDF417's thin rows stop blurring together. */
export const resizeVertical = (g: GrayImage, scaleY: number) => resize(g, 1, scaleY);

/** Scales so the longest side is at most `max` pixels. */
export const fitWithin = (g: GrayImage, max: number) => {
  const k = max / Math.max(g.width, g.height);
  return k < 1 ? resize(g, k, k) : g;
};

/** Unsharp mask (3×3). */
export function sharpen(g: GrayImage, amount = 1.2): GrayImage {
  const { width: w, height: h } = g, s = g.data, out = new Float32Array(s.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let sum = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx; if (xx < 0 || xx >= w) continue;
        const k = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
        sum += s[yy * w + xx]! * k; n += k;
      }
    }
    const v = s[y * w + x]!;
    out[y * w + x] = v + amount * (v - sum / n);
  }
  return { width: w, height: h, data: out };
}

/** Full black-to-white range, using the 2nd and 98th percentile so glare or a dark edge doesn't set it. */
export function normalizeContrast(g: GrayImage): GrayImage {
  const sample: number[] = [];
  for (let i = 0; i < g.data.length; i += 17) sample.push(g.data[i]!);
  sample.sort((a, b) => a - b);
  const lo = sample[Math.floor(sample.length * 0.02)] ?? 0, hi = sample[Math.floor(sample.length * 0.98)] ?? 255, span = hi - lo || 1;
  const data = new Float32Array(g.data.length);
  for (let i = 0; i < data.length; i++) data[i] = Math.max(0, Math.min(255, ((g.data[i]! - lo) / span) * 255));
  return { width: g.width, height: g.height, data };
}

/** Quarter-turn rotation, clockwise. */
export function rotate(g: GrayImage, degrees: Rotation): GrayImage {
  if (degrees === 0) return g;
  const { width: w, height: h } = g, swap = degrees !== 180;
  const width = swap ? h : w, height = swap ? w : h, data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [nx, ny] = degrees === 90 ? [h - 1 - y, x] : degrees === 180 ? [w - 1 - x, h - 1 - y] : [y, w - 1 - x];
    data[ny * width + nx] = g.data[y * w + x]!;
  }
  return { width, height, data };
}

/** Part of the picture; the box is clamped to the image. */
export function crop(g: GrayImage, box: { x: number; y: number; width: number; height: number }): GrayImage {
  const x0 = Math.max(0, Math.floor(box.x)), y0 = Math.max(0, Math.floor(box.y));
  const width = Math.max(1, Math.min(g.width - x0, Math.round(box.width))), height = Math.max(1, Math.min(g.height - y0, Math.round(box.height)));
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) data.set(g.data.subarray((y0 + y) * g.width + x0, (y0 + y) * g.width + x0 + width), y * width);
  return { width, height, data };
}

/** Average brightness 0–255 (sampled). */
export function brightness(g: GrayImage) {
  let sum = 0, n = 0;
  for (let i = 0; i < g.data.length; i += 31) { sum += g.data[i]!; n++; }
  return n ? sum / n : 0;
}

/** For the barcode reader (RGBA ImageData shape). */
export function toImageData(g: GrayImage) {
  const data = new Uint8ClampedArray(g.width * g.height * 4);
  for (let i = 0; i < g.data.length; i++) { const v = g.data[i]!; data[i * 4] = v; data[i * 4 + 1] = v; data[i * 4 + 2] = v; data[i * 4 + 3] = 255; }
  return { data, width: g.width, height: g.height, colorSpace: "srgb" } as ImageData;
}

/** Grayscale → PNG bytes (tests and debugging). */
export function toPng(g: GrayImage) {
  const png = new PNG({ width: g.width, height: g.height });
  for (let i = 0; i < g.data.length; i++) { const v = Math.max(0, Math.min(255, Math.round(g.data[i]!))); png.data[i * 4] = v; png.data[i * 4 + 1] = v; png.data[i * 4 + 2] = v; png.data[i * 4 + 3] = 255; }
  return PNG.sync.write(png);
}
