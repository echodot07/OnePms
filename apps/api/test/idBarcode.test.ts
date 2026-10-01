/**
 * ID barcode reading: horizontal and vertical cards, every quarter turn,
 * phone held portrait or landscape, low contrast, soft focus, squashed rows.
 * The cards are plain generated test pictures (a fictional sample license
 * barcode on a gray card), not copies of any real state design.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { sampleAamva, parseAamva, validateAamva } from "../src/domain/aamva.js";
import { decodeIdBarcode, getCardOrientation } from "../src/domain/barcode.js";
import { crop, resize, rotate, toPng, type GrayImage, type Rotation } from "../src/domain/idImage.js";

let barcode: GrayImage;
let modules: GrayImage;

before(async () => {
  const { prepareZXingModule, writeBarcode } = await import("zxing-wasm/full");
  const req = createRequire(import.meta.url);
  const w = readFileSync(req.resolve("zxing-wasm/full/zxing_full.wasm"));
  await prepareZXingModule({ overrides: { wasmBinary: w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength) as ArrayBuffer }, fireImmediately: true });
  const out: any = await writeBarcode(sampleAamva(0), { format: "PDF417", scale: 3 } as any);
  const { PNG } = await import("pngjs");
  const png = PNG.sync.read(Buffer.from(await out.image.arrayBuffer()));
  const data = new Float32Array(png.width * png.height);
  for (let i = 0; i < data.length; i++) data[i] = png.data[i * 4]!;
  barcode = { width: png.width, height: png.height, data };
  const one: any = await writeBarcode(sampleAamva(0), { format: "PDF417", scale: 1 } as any);
  const p1 = PNG.sync.read(Buffer.from(await one.image.arrayBuffer()));
  modules = { width: p1.width, height: p1.height, data: Float32Array.from({ length: p1.width * p1.height }, (_, i) => p1.data[i * 4]!) };
});

/** Rows about 1 pixel tall, blurred across and along, gray, with fixed noise. */
function thinRows(): GrayImage {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const g = resize(modules, 2.2, 2.2 * 0.45);
  const box = (img: GrayImage, rx: number, ry: number): GrayImage => {
    const out = new Float32Array(img.data.length);
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      let s = 0, n = 0;
      for (let dy = -ry; dy <= ry; dy++) for (let dx = -rx; dx <= rx; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= 0 && yy < img.height && xx >= 0 && xx < img.width) { s += img.data[yy * img.width + xx]!; n++; }
      }
      out[y * img.width + x] = s / n;
    }
    return { ...img, data: out };
  };
  const b = box(box(g, 0, 1), 1, 0);
  const W = b.width + 80, H = b.height + 80, data = new Float32Array(W * H).fill(230);
  for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) data[(y + 40) * W + x + 40] = b.data[y * b.width + x]!;
  for (let i = 0; i < data.length; i++) data[i] = 60 + data[i]! * 0.6 + (rnd() - 0.5) * 30;
  return { width: W, height: H, data };
}

/** A card (ID-1 shape) with the barcode on its lower part, on a darker table, in a camera frame. */
function card(vertical: boolean, o: { contrast?: number; frame?: "portrait" | "landscape" } = {}): GrayImage {
  const cw = vertical ? 700 : 1110, ch = vertical ? 1110 : 700;
  const fw = o.frame === "portrait" ? 1300 : o.frame === "landscape" ? 1800 : cw + 120;
  const fh = o.frame === "portrait" ? 1800 : o.frame === "landscape" ? 1300 : ch + 120;
  const img: GrayImage = { width: fw, height: fh, data: new Float32Array(fw * fh).fill(70) };
  const ox = Math.round((fw - cw) / 2), oy = Math.round((fh - ch) / 2);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) img.data[(oy + y) * fw + ox + x] = 225;
  // Horizontal cards: barcode across the bottom. Vertical: barcode runs up the card.
  const bc = vertical ? rotate(barcode, 90) : barcode;
  const k = Math.min((cw * 0.9) / bc.width, (ch * (vertical ? 0.85 : 0.5)) / bc.height);
  const b = resize(bc, k, k);
  const bx = ox + Math.round((cw - b.width) / 2), by = oy + (vertical ? Math.round((ch - b.height) / 2) : ch - b.height - 30);
  const c = o.contrast ?? 1;
  for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) img.data[(by + y) * fw + bx + x] = 128 + (b.data[y * b.width + x]! - 128) * c;
  return img;
}

/** Soft focus: 5×5 box blur. */
function blur(g: GrayImage): GrayImage {
  const out = new Float32Array(g.data.length);
  for (let y = 0; y < g.height; y++) for (let x = 0; x < g.width; x++) {
    let s = 0, n = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy >= 0 && yy < g.height && xx >= 0 && xx < g.width) { s += g.data[yy * g.width + xx]!; n++; }
    }
    out[y * g.width + x] = s / n;
  }
  return { ...g, data: out };
}

const expected = parseAamva(sampleAamva(0));
async function reads(g: GrayImage, label: string) {
  const r = await decodeIdBarcode(toPng(g));
  assert.ok(r.text, `${label}: not read (${JSON.stringify((r as any).hint)})`);
  // Same data whatever way the card was held.
  assert.deepEqual(parseAamva(r.text!), expected, label);
  return r as Exclude<typeof r, { text: null }>;
}

describe("ID barcode: horizontal and vertical cards", () => {
  for (const turn of [0, 90, 180, 270] as Rotation[]) {
    it(`horizontal ID turned ${turn}°`, async () => { await reads(rotate(card(false), turn), `horizontal ${turn}`); });
    it(`vertical ID turned ${turn}°`, async () => { await reads(rotate(card(true), turn), `vertical ${turn}`); });
  }
  it("vertical ID reports that its barcode runs up and down", async () => {
    const r = await reads(card(true), "vertical");
    assert.equal(r.orientation, "VERTICAL");
    assert.ok(r.rotation === 90 || r.rotation === 270, `rotation ${r.rotation}`);
  });
  for (const frame of ["portrait", "landscape"] as const) {
    it(`phone ${frame} + horizontal ID`, async () => { await reads(card(false, { frame }), `${frame} horizontal`); });
    it(`phone ${frame} + vertical ID`, async () => { await reads(card(true, { frame }), `${frame} vertical`); });
  }
  it("vertical ID, low contrast", async () => { await reads(card(true, { contrast: 0.25 }), "low contrast"); });
  it("vertical ID, soft focus", async () => { await reads(blur(card(true)), "blurred"); });
  // Thin, smeared rows with noise: what real phone frames looked like. The plain read fails; the stretch step reads it.
  for (const turn of [0, 90, 180, 270] as Rotation[]) {
    it(`thin smeared rows need the 1.5× stretch (barcode turned ${turn}°, ${turn % 180 ? "vertical" : "horizontal"})`, async () => {
      const r = await reads(rotate(thinRows(), turn), `thin ${turn}`);
      assert.equal(r.rotation, turn, "reports how far the ID was turned");
      if (turn === 0) assert.equal(r.preprocessing, "STRETCH_150");
    });
  }
  it("a picture with no barcode says so, with a hint", async () => {
    const r = await decodeIdBarcode(toPng(crop(card(false), { x: 0, y: 0, width: 400, height: 300 })));
    assert.equal(r.text, null);
    assert.equal((r as any).hint.barcodeSeen, false);
  });
});

describe("AAMVA checks", () => {
  it("accepts a license barcode and rejects other barcodes", () => {
    assert.equal(validateAamva(sampleAamva(1)).ok, true);
    assert.equal(validateAamva("https://example.com/menu").ok, false);
    assert.equal(validateAamva("DCSSMITH").ok, false, "one field isn't enough");
  });
  it("reads eye colour, height and the document discriminator", () => {
    const f = parseAamva(sampleAamva(0) + "\nDAYBRO\nDAU065 IN");
    assert.equal(f.eyeColor, "BRO");
    assert.equal(f.height, "065 IN");
    assert.equal(f.documentDiscriminator, "TEST0000001");
  });
  it("orientation from width and height", () => {
    assert.equal(getCardOrientation(856, 540), "HORIZONTAL");
    assert.equal(getCardOrientation(540, 856), "VERTICAL");
    assert.equal(getCardOrientation(500, 500), "UNKNOWN");
  });
});

describe("AAMVA: scanner set to drop line breaks", () => {
  it("reads every field when the whole barcode arrives as one line", () => {
    const oneLine = sampleAamva(0).replace(/[\n\x1e]/g, "");
    const f = parseAamva(oneLine);
    assert.equal(f.idNumber, "R123456789");
    assert.equal(f.firstName, "Maria");
    assert.equal(f.middleName, "Elena");
    assert.equal(f.lastName, "Rivera");
    assert.equal(f.dateOfBirth, "1988-04-12");
    assert.equal(f.expiresOn, "2029-04-12");
    assert.equal(f.address, "1420 Elm St");
    assert.equal(f.city, "Florissant");
    assert.equal(f.region, "MO");
    assert.equal(f.postalCode, "63031");
    assert.ok(validateAamva(oneLine).ok);
  });

  it("doesn't split a name that contains an element code (DAQUINO)", () => {
    const raw = "@ANSI 636030090002DL00410278ZM03190008DLDAQD1234567DCSDAQUINODACJOSEDBB05061985DBA05062030DAG12 MAIN STDAICLAYTONDAJMODAK631050000DCGUSA";
    const f = parseAamva(raw);
    assert.equal(f.idNumber, "D1234567");
    assert.equal(f.lastName, "Daquino");
    assert.equal(f.firstName, "Jose");
    assert.equal(f.dateOfBirth, "1985-05-06");
    assert.equal(f.city, "Clayton");
    assert.equal(f.postalCode, "63105");
  });

  it("line-by-line barcodes still read the same way", () => {
    assert.equal(parseAamva(sampleAamva(1)).lastName, "Carter");
    assert.equal(parseAamva(sampleAamva(1)).address, "88 Pine Ave Apt 4");
  });
});
