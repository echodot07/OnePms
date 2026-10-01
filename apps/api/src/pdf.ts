/**
 * PDF output (pdfkit, built-in Helvetica): guest documents, receipts,
 * folios, night audit reports and settlement exports.
 */
import PDFDocument from "pdfkit";
import { MERGE_FIELDS, fill, folioRows, folioTotals, type DocSnapshot } from "./domain/documents.js";

type Doc = InstanceType<typeof PDFDocument>;

const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Helvetica has no glyphs for bullets/checks; swap them for plain characters. */
const plain = (v: unknown) => String(v ?? "").replace(/••/g, "x").replace(/[·•]/g, "-").replace(/[✓]/g, "X").replace(/[–—]/g, "-").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, "");

function collect(doc: Doc) {
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  return new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
}

function dataUrlBytes(url: string | null | undefined) {
  const m = url?.match(/^data:image\/(png|jpeg|jpg);base64,(.+)$/);
  return m ? Buffer.from(m[2]!, "base64") : null;
}

const bottom = (doc: Doc) => doc.page.height - doc.page.margins.bottom;
function ensure(doc: Doc, h: number) { if (doc.y + h > bottom(doc)) doc.addPage(); }

export async function renderDocumentPdf(snap: DocSnapshot, signatureDataUrl: string | null) {
  const doc = new PDFDocument({ size: "LETTER", margin: 48, info: { Title: plain(snap.title) } });
  const done = collect(doc);
  const v = snap.values;
  const W = doc.page.width - 96;
  if (snap.testMode) {
    doc.save().rect(48, doc.y, W, 22).lineWidth(1.5).dash(4, { space: 3 }).strokeColor("#b45309").stroke().restore();
    doc.fillColor("#b45309").font("Helvetica-Bold").fontSize(10).text("TEST MODE - not a real signature or transaction", 56, doc.y + 6);
    doc.moveDown(0.8).fillColor("#111");
  }
  const logo = snap.content.showLogo ? dataUrlBytes(snap.logo) : null;
  const top = doc.y;
  if (logo) { try { doc.image(logo, 48, top, { fit: [140, 48] }); } catch { /* unsupported image */ } }
  doc.font("Helvetica-Bold").fontSize(15).fillColor("#111").text(plain(v["hotel.name"]), logo ? 200 : 48, top, { width: logo ? W - 152 : W });
  if (snap.content.showHotelContact) {
    doc.font("Helvetica").fontSize(9).fillColor("#555").text(plain([v["hotel.address"], v["hotel.phone"], v["hotel.email"], v["hotel.website"]].filter(Boolean).join(" - ")), { width: logo ? W - 152 : W });
  }
  doc.y = Math.max(doc.y, top + (logo ? 52 : 0)) + 6;
  doc.moveTo(48, doc.y).lineTo(48 + W, doc.y).lineWidth(1.5).strokeColor("#111").stroke();
  doc.moveDown(0.6);
  doc.font("Helvetica-Bold").fontSize(17).fillColor("#111").text(plain(fill(snap.title, v)), 48);
  doc.moveDown(0.4);

  const heading = (t: string) => {
    ensure(doc, 40);
    doc.moveDown(0.5).font("Helvetica-Bold").fontSize(11).fillColor("#111").text(plain(t), 48);
    doc.moveTo(48, doc.y + 1).lineTo(48 + W, doc.y + 1).lineWidth(0.5).strokeColor("#ccc").stroke();
    doc.moveDown(0.3);
  };
  const pairs = (rows: [string, string][]) => {
    const colW = W / 2;
    for (let i = 0; i < rows.length; i += 2) {
      ensure(doc, 16);
      const y = doc.y;
      let h = 0;
      rows.slice(i, i + 2).forEach(([k, val], j) => {
        const x = 48 + j * colW;
        doc.font("Helvetica-Bold").fontSize(9).fillColor("#444").text(plain(k), x, y, { width: 105 });
        doc.font("Helvetica").fontSize(10).fillColor("#111").text(plain(val), x + 110, y, { width: colW - 118 });
        h = Math.max(h, doc.y - y);
      });
      doc.y = y + h + 3;
    }
  };

  for (const b of snap.content.blocks) {
    switch (b.type) {
      case "heading": heading(fill(b.text, v)); break;
      case "text": ensure(doc, 30); doc.font("Helvetica").fontSize(10).fillColor("#111").text(plain(fill(b.text, v)), 48, doc.y, { width: W }); doc.moveDown(0.5); break;
      case "fields": if (b.title) heading(b.title); pairs(b.fields.map((k) => [MERGE_FIELDS[k]?.label ?? k, v[k] ?? ""])); break;
      case "checkbox": {
        ensure(doc, 20);
        const y = doc.y;
        doc.rect(48, y + 1, 10, 10).lineWidth(1).strokeColor("#111").stroke();
        if (snap.answers[b.id]) doc.font("Helvetica-Bold").fontSize(9).text("X", 50.5, y + 2);
        doc.font("Helvetica").fontSize(10).fillColor("#111").text(plain(fill(b.label, v)), 66, y, { width: W - 18 });
        doc.moveDown(0.3);
        break;
      }
      case "signature": {
        ensure(doc, 90);
        doc.moveDown(0.6);
        const y = doc.y;
        const sig = dataUrlBytes(signatureDataUrl);
        if (sig) { try { doc.image(sig, 52, y, { fit: [260, 60] }); } catch { /* ignore */ } }
        doc.moveTo(48, y + 64).lineTo(48 + 300, y + 64).lineWidth(1).strokeColor("#111").stroke();
        doc.font("Helvetica").fontSize(9).fillColor("#555").text(plain(`${b.label}${snap.signerName ? ` - ${snap.signerName}` : ""}${snap.signedAt ? ` - ${new Date(snap.signedAt).toLocaleString("en-US")}` : ""}`), 48, y + 68, { width: W });
        doc.moveDown(0.5);
        break;
      }
      case "employee": ensure(doc, 20); doc.moveDown(0.4).font("Helvetica").fontSize(9).fillColor("#555").text(plain(`${b.label}: ${snap.employee ?? v["employee.name"] ?? ""} - ${v["today"] ?? ""}`), 48, doc.y, { width: W }); break;
      case "charges": {
        const rows = folioRows(snap.folio ?? [], b.taxesSeparate);
        table(doc, [{ label: "Date", w: 80 }, { label: "Description", w: W - 80 - 170 }, { label: "Charges", w: 85, right: true }, { label: "Credits", w: 85, right: true }],
          rows.map((r) => [r.date, r.description, r.amountCents > 0 ? usd(r.amountCents) : "", r.amountCents < 0 ? usd(-r.amountCents) : ""]));
        break;
      }
      case "totals": { const t = folioTotals(snap.folio ?? []); doc.moveDown(0.3); pairs([["Total charges", usd(t.charges)], ["Payments and credits", usd(t.credits)], ["Balance due", usd(t.balance)]]); break; }
      case "payment": {
        const p = snap.payment;
        if (p) pairs(([["Date", p.date], ["Type", p.type], ["Method", p.card ?? p.method], ["Amount", usd(p.amountCents)], ["Approval", p.authCode ?? ""], ["Reference", p.reference ?? ""], ["Terminal", [p.terminal, p.station].filter(Boolean).join(" - ")], ["Status", p.status]] as [string, string][]).filter(([, x]) => x));
        break;
      }
    }
  }
  if (snap.content.footer) { ensure(doc, 30); doc.moveDown(1).font("Helvetica").fontSize(9).fillColor("#555").text(plain(fill(snap.content.footer, v)), 48, doc.y, { width: W }); }
  if (snap.signedAt) doc.moveDown(0.6).fontSize(8).fillColor("#777").text(plain(`Signed electronically by ${snap.signerName} on ${new Date(snap.signedAt).toLocaleString("en-US")} - template version ${snap.templateVersion}`), 48, doc.y, { width: W });
  doc.end();
  return done;
}

type Col = { label: string; w: number; right?: boolean };
function table(doc: Doc, cols: Col[], rows: string[][], opts: { bold?: boolean[]; fontSize?: number; gap?: number } = {}) {
  const fs = opts.fontSize ?? 9;
  const gap = opts.gap ?? 3;
  const x0 = doc.page.margins.left;
  const header = () => {
    const y = doc.y;
    let x = x0;
    doc.font("Helvetica-Bold").fontSize(fs - 1).fillColor("#555");
    let h = 0;
    for (const c of cols) { doc.text(plain(c.label).toUpperCase(), x + 2, y, { width: c.w - 4, align: c.right ? "right" : "left" }); h = Math.max(h, doc.y - y); x += c.w; }
    doc.y = y + h + 2;
    doc.moveTo(x0, doc.y).lineTo(x0 + cols.reduce((a, c) => a + c.w, 0), doc.y).lineWidth(0.7).strokeColor("#999").stroke();
    doc.y += 3;
  };
  ensure(doc, 30);
  header();
  rows.forEach((r, i) => {
    doc.font(opts.bold?.[i] ? "Helvetica-Bold" : "Helvetica").fontSize(fs);
    const h = Math.max(...cols.map((c, j) => doc.heightOfString(plain(r[j]), { width: c.w - 4 })));
    if (doc.y + h > bottom(doc)) { doc.addPage(); header(); doc.font(opts.bold?.[i] ? "Helvetica-Bold" : "Helvetica").fontSize(fs); }
    const y = doc.y;
    let x = x0;
    doc.fillColor("#111");
    cols.forEach((c, j) => { doc.text(plain(r[j]), x + 2, y, { width: c.w - 4, align: c.right ? "right" : "left" }); x += c.w; });
    doc.y = y + h + gap;
  });
  doc.x = x0;
}

// ---------------------------------------------------------------- Reports

type RCol = { key: string; label: string; type?: string };
type RSection = { title?: string; note?: string; columns: RCol[]; rows: Record<string, any>[]; totals?: Record<string, any>; empty?: string };
export type PdfReport = { id?: string; title: string; subtitle: string; sections: RSection[]; notes?: string[]; onePage?: boolean };

const cellText = (v: any, type?: string) => {
  if (v == null || v === "") return "";
  if (type === "money") return usd(Number(v));
  if (type === "int") return Number(v).toLocaleString("en-US");
  if (type === "pct") return typeof v === "number" ? v.toFixed(2) : String(v);
  if (type === "bool") return v ? "Yes" : "";
  return String(v);
};

export async function renderReportPdf(r: PdfReport, footer?: string) {
  // One sheet (Managers Report; archived copies predate the flag): smaller type and tighter rows,
  // shrinking a step at a time until it all fits on one page.
  if (!(r.onePage ?? r.id === "managers")) return drawReport(r, footer, 0).done;
  const steps = [1, 0.92, 0.85, 0.78, 0.72, 0.66];
  for (const scale of steps) {
    const out = drawReport(r, footer, scale);
    if (out.pages === 1 || scale === steps.at(-1)) return out.done;
  }
  throw new Error("unreachable");
}

/** scale 0 = normal layout; otherwise the compact one-page layout at that size. */
function drawReport(r: PdfReport, footer: string | undefined, scale: number) {
  const one = scale > 0;
  const z = (normal: number, compact: number) => (one ? compact * scale : normal);
  const wide = !one && r.sections.some((sct) => sct.columns.length > 7);
  const M = one ? 28 : 36;
  const doc = new PDFDocument({ size: "LETTER", layout: wide ? "landscape" : "portrait", margin: M, bufferPages: one, info: { Title: plain(r.title) } });
  const done = collect(doc);
  const W = doc.page.width - M * 2;
  doc.font("Helvetica-Bold").fontSize(z(15, 13)).fillColor("#111").text(plain(r.title));
  doc.font("Helvetica").fontSize(z(9, 9)).fillColor("#555").text(plain(r.subtitle));
  for (const n of r.notes ?? []) doc.moveDown(one ? 0.15 : 0.3).fontSize(z(8.5, 7.5)).fillColor("#7c2d12").text(plain(n), { width: W });
  for (const sct of r.sections) {
    if (!one) ensure(doc, 50);
    doc.moveDown(one ? 0.35 : 0.8);
    if (sct.title) doc.font("Helvetica-Bold").fontSize(z(11, 9.5)).fillColor("#111").text(plain(sct.title), M);
    if (sct.note) doc.font("Helvetica").fontSize(z(8.5, 7.5)).fillColor("#555").text(plain(sct.note), M, doc.y, { width: W });
    doc.moveDown(0.2);
    if (!sct.rows.length) { doc.font("Helvetica-Oblique").fontSize(z(9, 7.5)).fillColor("#555").text(plain(sct.empty ?? "Nothing to show."), M); continue; }
    const cols = sct.columns;
    const isNum = (c: RCol) => c.type === "money" || c.type === "int" || c.type === "pct" || c.type === "figure";
    const weight = cols.map((c) => (isNum(c) ? 1 : c.type === "bool" ? 0.6 : 1.6));
    const sum = weight.reduce((a, b) => a + b, 0);
    const pcols: Col[] = cols.map((c, i) => ({ label: c.label, w: (W * weight[i]!) / sum, right: isNum(c) }));
    const rows = sct.rows.map((row) => cols.map((c) => cellText(row[c.key], c.type)));
    const bold = rows.map(() => false);
    if (sct.totals) { rows.push(cols.map((c) => cellText(sct.totals![c.key], c.type))); bold.push(true); }
    table(doc, pcols, rows, { bold, fontSize: one ? 7.5 * scale : cols.length > 10 ? 7 : 8.5, gap: one ? 1.2 * scale : 3 });
  }
  if (footer) doc.moveDown(one ? 0.5 : 1).font("Helvetica").fontSize(8).fillColor("#777").text(plain(footer), M);
  const pages = one ? doc.bufferedPageRange().count : 0;
  doc.end();
  return { done, pages };
}
