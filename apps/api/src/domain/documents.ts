/**
 * Guest documents: fills a template with a reservation's data and renders
 * it as HTML (screen/print) or PDF. Signed documents are rendered from
 * their frozen snapshot, never from the current template.
 */
import { and, asc, desc, eq, inArray, lte, or, isNull, gte } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db, DocBlock, DocContent } from "@onepms/db";
import { cardLabel } from "./folio.js";
import { nightsBetween } from "./dates.js";

export const MERGE_FIELDS: Record<string, { label: string; sample: string }> = {
  "hotel.name": { label: "Hotel name", sample: "Welcome Suites Hazelwood" },
  "hotel.address": { label: "Hotel address", sample: "123 Main St, Hazelwood, MO 63042" },
  "hotel.phone": { label: "Hotel phone", sample: "(314) 555-0100" },
  "hotel.email": { label: "Hotel email", sample: "frontdesk@example.com" },
  "hotel.website": { label: "Hotel website", sample: "www.example.com" },
  "hotel.checkInTime": { label: "Check-in time", sample: "3:00 PM" },
  "hotel.checkOutTime": { label: "Check-out time", sample: "11:00 AM" },
  "guest.name": { label: "Guest", sample: "Maria Rivera" },
  "guest.firstName": { label: "First name", sample: "Maria" },
  "guest.lastName": { label: "Last name", sample: "Rivera" },
  "guest.address": { label: "Address", sample: "1420 Elm St, Florissant, MO 63031" },
  "guest.phone": { label: "Phone", sample: "(314) 555-0199" },
  "guest.email": { label: "Email", sample: "maria@example.com" },
  "guest.company": { label: "Company", sample: "Acme Logistics" },
  "guest.id": { label: "ID", sample: "Driver's license ••6789 (MO)" },
  "stay.confirmation": { label: "Confirmation #", sample: "WH-100245" },
  "stay.arrival": { label: "Arrival", sample: "Thu, Sep 24, 2026" },
  "stay.departure": { label: "Departure", sample: "Thu, Oct 1, 2026" },
  "stay.nights": { label: "Nights", sample: "7" },
  "stay.adults": { label: "Adults", sample: "1" },
  "stay.children": { label: "Children", sample: "0" },
  "stay.occupants": { label: "Other occupants", sample: "Luis Rivera" },
  "stay.vehicle": { label: "Vehicle", sample: "MO ABC1234 · Blue Honda Civic" },
  "room.number": { label: "Room", sample: "214" },
  "room.type": { label: "Room type", sample: "Queen Bed Suite with Kitchen" },
  "rate.code": { label: "Rate code", sample: "WEEKLY" },
  "rate.nightly": { label: "Nightly rate", sample: "$75.00" },
  "rate.total": { label: "Room total", sample: "$525.00" },
  "tax.rate": { label: "Tax rate", sample: "22.238%" },
  "fees.list": { label: "Fees", sample: "Pet fee $25.00" },
  "deposit.amount": { label: "Security deposit", sample: "$100.00" },
  "folio.number": { label: "Folio #", sample: "F-1045" },
  "folio.balance": { label: "Balance due", sample: "$0.00" },
  "today": { label: "Date", sample: "Sep 24, 2026" },
  "employee.name": { label: "Employee", sample: "Front Desk" },
};

export type FolioLine = { date: string; description: string; code: string; amountCents: number; kind: string };
export type PaymentInfo = { date: string; type: string; method: string; card: string | null; amountCents: number; authCode: string | null; reference: string | null; terminal: string | null; station: string | null; testMode: boolean; status: string };

export interface DocData {
  values: Record<string, string>;
  logo: string | null;
  folio: FolioLine[] | null;
  payment: PaymentInfo | null;
}

export interface DocSnapshot extends DocData {
  content: DocContent;
  title: string;
  answers: Record<string, boolean>;
  signerName: string | null;
  employee: string | null;
  signedAt: string | null;
  testMode: boolean;
  templateVersion: number;
}

const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const longDate = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const time12 = (t: string | null | undefined) => {
  if (!t) return "";
  const [h, m] = t.split(":").map(Number);
  return `${((h! + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h! < 12 ? "AM" : "PM"}`;
};

export type Branding = { phone?: string; email?: string; website?: string; logoDataUrl?: string };
export const brandingOf = (p: typeof s.properties.$inferSelect): Branding => ((p.settings as any)?.branding ?? {}) as Branding;

async function hotelValues(db: Db, propertyId: string) {
  const [p] = await db.select().from(s.properties).where(eq(s.properties.id, propertyId));
  const b = brandingOf(p!);
  const addr = [p!.addressLine1, p!.city, [p!.region, p!.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return {
    prop: p!,
    logo: b.logoDataUrl ?? null,
    values: {
      "hotel.name": p!.name, "hotel.address": addr, "hotel.phone": b.phone ?? "", "hotel.email": b.email ?? "", "hotel.website": b.website ?? "",
      "hotel.checkInTime": time12(p!.checkInTime), "hotel.checkOutTime": time12(p!.checkOutTime),
    } as Record<string, string>,
  };
}

/** Sample data for previews in the template editor. */
export async function sampleData(db: Db, propertyId: string): Promise<DocData> {
  const h = await hotelValues(db, propertyId);
  const values = Object.fromEntries(Object.entries(MERGE_FIELDS).map(([k, f]) => [k, f.sample]));
  Object.assign(values, h.values);
  return {
    values, logo: h.logo,
    folio: [
      { date: "2026-09-24", description: "Room charge", code: "RM", amountCents: 7500, kind: "room" },
      { date: "2026-09-24", description: "State Lodging Tax", code: "TAX-24000", amountCents: 749, kind: "tax" },
      { date: "2026-09-24", description: "City Accommodations Tax", code: "TAX-24500", amountCents: 375, kind: "tax" },
      { date: "2026-09-24", description: "Pet fee", code: "PET", amountCents: 2500, kind: "fee" },
      { date: "2026-09-24", description: "Card payment VISA ••4242", code: "PMT-CARD", amountCents: -11124, kind: "payment" },
    ],
    payment: { date: "2026-09-24", type: "sale", method: "card", card: "VISA ••4242", amountCents: 11124, authCode: "A1B2C3", reference: "SIM-SALE-1234", terminal: "FD1 terminal", station: "Front Desk 1", testMode: true, status: "approved" },
  };
}

/** Everything a document can show about one reservation. */
export async function reservationData(db: Db, propertyId: string, reservationId: string, employee: string | null, opts: { excludeEntries?: Set<string> } = {}): Promise<DocData> {
  const h = await hotelValues(db, propertyId);
  const [res] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, reservationId), eq(s.reservations.propertyId, propertyId)));
  if (!res) throw new Error("Reservation not found");
  const [g] = await db.select().from(s.guests).where(eq(s.guests.id, res.primaryGuestId));
  const occupants = await db.select({ first: s.guests.firstName, last: s.guests.lastName }).from(s.reservationOccupants)
    .innerJoin(s.guests, eq(s.guests.id, s.reservationOccupants.guestId))
    .where(and(eq(s.reservationOccupants.reservationId, reservationId), eq(s.reservationOccupants.role, "occupant")));
  const [rr] = await db.select({ rr: s.reservationRooms, room: s.rooms.number, type: s.roomTypes.name, plan: s.ratePlans.code }).from(s.reservationRooms)
    .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
    .innerJoin(s.ratePlans, eq(s.ratePlans.id, s.reservationRooms.ratePlanId))
    .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
    .where(eq(s.reservationRooms.reservationId, reservationId))
    .orderBy(desc(eq(s.reservationRooms.state, "active")), desc(s.reservationRooms.startDate)).limit(1);
  const rrIds = (await db.select({ id: s.reservationRooms.id }).from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, reservationId), inArray(s.reservationRooms.state, ["active", "moved"])))).map((x) => x.id);
  const nightly = rrIds.length ? await db.select().from(s.reservationNightlyRates).where(inArray(s.reservationNightlyRates.reservationRoomId, rrIds)).orderBy(asc(s.reservationNightlyRates.stayDate)) : [];
  const roomTotal = nightly.reduce((a, n) => a + n.amountCents, 0);
  const firstRate = nightly[0]?.amountCents ?? res.rateOverrideCents ?? 0;
  const taxes = await db.select().from(s.taxRules).where(and(eq(s.taxRules.propertyId, propertyId), lte(s.taxRules.effectiveFrom, res.arrivalDate), or(isNull(s.taxRules.effectiveTo), gte(s.taxRules.effectiveTo, res.arrivalDate))));
  const taxPct = taxes.reduce((a, t) => a + Number(t.ratePercent ?? 0), 0);
  const [ident] = await db.select().from(s.guestIdentifications).where(eq(s.guestIdentifications.guestId, g!.id)).orderBy(desc(s.guestIdentifications.createdAt)).limit(1);
  const idTypes = new Map((await db.select().from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, propertyId), eq(s.lookupValues.list, "id_type")))).map((l) => [l.code, l.label]));
  const idLabel = ident ? `${idTypes.get(ident.idType) ?? ident.idType} ••${ident.numberLast4 ?? ""}${ident.issuingRegion ? ` (${ident.issuingRegion})` : ""}` : g!.idType ? `${idTypes.get(g!.idType) ?? g!.idType} ••${g!.idLast4 ?? ""}` : "";

  const [folio] = await db.select().from(s.folios).where(eq(s.folios.reservationId, reservationId)).orderBy(asc(s.folios.createdAt)).limit(1);
  const all = folio ? await db.select().from(s.folioEntries).where(eq(s.folioEntries.folioId, folio.id)).orderBy(asc(s.folioEntries.createdAt)) : [];
  // Printing only some lines: the balance shown is for the lines printed.
  const entries = opts.excludeEntries?.size ? all.filter((e) => !opts.excludeEntries!.has(e.id)) : all;
  const fees = entries.filter((e) => e.kind === "fee" || e.kind === "incidental");
  const [dep] = await db.select().from(s.securityDeposits).where(eq(s.securityDeposits.reservationId, reservationId)).limit(1);
  const nights = nightsBetween(res.arrivalDate, res.departureDate).length;
  const vehicle = res.hasNoVehicle ? "No vehicle" : [res.plateRegion, res.licensePlate].filter(Boolean).join(" ") + (res.vehicleDescription ? ` · ${res.vehicleDescription}` : "");

  const values: Record<string, string> = {
    ...h.values,
    "guest.name": `${g!.firstName} ${g!.lastName}`, "guest.firstName": g!.firstName, "guest.lastName": g!.lastName,
    "guest.address": [g!.address, g!.city, [g!.region, g!.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
    "guest.phone": g!.phone ?? "", "guest.email": g!.email ?? "", "guest.company": g!.companyName ?? res.corporateName ?? "", "guest.id": idLabel,
    "stay.confirmation": res.confirmationNumber, "stay.arrival": longDate(res.arrivalDate), "stay.departure": longDate(res.departureDate),
    "stay.nights": String(nights), "stay.adults": String(res.adults), "stay.children": String(res.children),
    "stay.occupants": occupants.map((o) => `${o.first} ${o.last}`).join(", "), "stay.vehicle": vehicle.trim(),
    "room.number": rr?.room ?? "Not assigned", "room.type": rr?.type ?? "", "rate.code": rr?.plan ?? "",
    "rate.nightly": usd(firstRate), "rate.total": usd(roomTotal),
    "tax.rate": res.taxExempt ? `Exempt${res.taxExemptReason ? ` (${res.taxExemptReason})` : ""}` : `${taxPct.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}%`,
    "fees.list": fees.map((f) => `${f.description} ${usd(f.amountCents)}`).join(", ") || "None",
    "deposit.amount": usd(dep?.requiredCents ?? h.prop.securityDepositCents),
    "folio.number": folio?.folioNumber ?? "", "folio.balance": usd(entries.reduce((a, e) => a + e.amountCents, 0)),
    "today": new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
    "employee.name": employee ?? "",
  };
  return {
    values, logo: h.logo,
    folio: entries.map((e) => ({ date: e.stayDate ?? e.businessDate, description: e.description, code: e.transactionCode, amountCents: e.amountCents, kind: e.kind })),
    payment: null,
  };
}

/** Adds the payment (for receipts) to a reservation's data. */
export async function paymentData(db: Db, propertyId: string, paymentId: string, employee: string | null): Promise<DocData & { reservationId: string | null }> {
  const [p] = await db.select({ p: s.paymentTransactions, station: s.stations.name, device: s.devices.name, res: s.folios.reservationId }).from(s.paymentTransactions)
    .leftJoin(s.stations, eq(s.stations.id, s.paymentTransactions.stationId))
    .leftJoin(s.devices, eq(s.devices.id, s.paymentTransactions.deviceId))
    .leftJoin(s.folios, eq(s.folios.id, s.paymentTransactions.folioId))
    .where(and(eq(s.paymentTransactions.id, paymentId), eq(s.paymentTransactions.propertyId, propertyId)));
  if (!p) throw new Error("Payment not found");
  const base = p.res ? await reservationData(db, propertyId, p.res, employee) : { ...(await sampleData(db, propertyId)), folio: null };
  if (!p.res) for (const k of Object.keys(base.values)) if (!k.startsWith("hotel.")) base.values[k] = "";
  return {
    ...base, reservationId: p.res,
    payment: {
      date: p.p.businessDate, type: p.p.type, method: p.p.method, card: p.p.method === "card" ? cardLabel(p.p.cardBrand, p.p.cardLast4) : null,
      amountCents: p.p.amountCents, authCode: p.p.authCode, reference: p.p.processorReference, terminal: p.device ?? p.p.terminalId, station: p.station,
      testMode: p.p.mode !== "production", status: p.p.status,
    },
  };
}

export const fill = (text: string, values: Record<string, string>) => text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k) => values[k] ?? "");

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Folio lines, optionally with taxes folded into the room line of the same night. */
export function folioRows(lines: FolioLine[], taxesSeparate: boolean) {
  if (taxesSeparate) return lines;
  const out: FolioLine[] = [];
  for (const l of lines) {
    const room = l.kind === "tax" ? [...out].reverse().find((o) => o.kind === "room" && o.date === l.date) : null;
    if (room) { room.amountCents += l.amountCents; room.description = room.description.includes("incl. tax") ? room.description : `${room.description} (incl. tax)`; }
    else out.push({ ...l });
  }
  return out;
}

export function folioTotals(lines: FolioLine[]) {
  const charges = lines.filter((l) => l.amountCents > 0 && !["payment", "refund"].includes(l.kind)).reduce((a, l) => a + l.amountCents, 0);
  const balance = lines.reduce((a, l) => a + l.amountCents, 0);
  return { charges, credits: charges - balance, balance };
}

/** Standalone printable HTML page for a document. */
export function renderDocumentHtml(snap: DocSnapshot, opts: { signatureDataUrl?: string | null; interactive?: boolean } = {}) {
  const v = snap.values;
  const c = snap.content;
  const blocks = c.blocks.map((b, i) => blockHtml(b, i, snap, opts)).join("\n");
  const contact = [v["hotel.address"], v["hotel.phone"], v["hotel.email"], v["hotel.website"]].filter(Boolean).map(esc).join(" · ");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(snap.title)}</title><style>
body{font:13px/1.45 -apple-system,"Segoe UI",Inter,Arial,sans-serif;color:#111;margin:32px;max-width:760px}
header{display:flex;gap:16px;align-items:center;border-bottom:2px solid #111;padding-bottom:10px;margin-bottom:14px}
header img{max-height:56px;max-width:180px}header h2{margin:0;font-size:18px}header small{color:#555}
h1{font-size:20px;margin:8px 0 12px}h3{font-size:14px;margin:16px 0 6px;border-bottom:1px solid #ddd;padding-bottom:3px}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:4px 24px}.grid div{display:flex;gap:8px}.grid b{min-width:120px;color:#444;font-weight:600}
.cb{display:flex;gap:8px;margin:6px 0}.cb .box{width:14px;height:14px;border:1.5px solid #111;flex:none;margin-top:2px;text-align:center;line-height:13px;font-size:12px}
.sig{margin-top:18px}.sig .line{border-bottom:1px solid #111;height:64px;display:flex;align-items:flex-end}.sig img{max-height:60px}
.sig small{color:#555}table{width:100%;border-collapse:collapse;margin-top:6px}th,td{padding:4px 6px;border-bottom:1px solid #e5e5e5;text-align:left}
th{font-size:11px;text-transform:uppercase;color:#555}td.r,th.r{text-align:right}.tot td{font-weight:700;border-bottom:none}
footer{margin-top:24px;color:#555;border-top:1px solid #ddd;padding-top:8px}.test{border:2px dashed #b45309;color:#b45309;padding:6px 10px;font-weight:700;margin-bottom:12px}
.meta{color:#555;font-size:11px;margin-top:14px}@media print{body{margin:12mm}}
</style></head><body>
${snap.testMode ? `<div class="test">TEST MODE — not a real ${snap.content.blocks.some((b) => b.type === "payment") ? "transaction" : "signature"}</div>` : ""}
<header>${c.showLogo && snap.logo ? `<img src="${esc(snap.logo)}" alt="">` : ""}<div><h2>${esc(v["hotel.name"])}</h2>${c.showHotelContact ? `<small>${contact}</small>` : ""}</div></header>
<h1>${esc(fill(snap.title, v))}</h1>
${blocks}
${c.footer ? `<footer>${esc(fill(c.footer, v))}</footer>` : ""}
${snap.signedAt ? `<div class="meta">Signed electronically by ${esc(snap.signerName)} on ${esc(new Date(snap.signedAt).toLocaleString("en-US"))} · Template version ${snap.templateVersion}</div>` : ""}
</body></html>`;
}

function blockHtml(b: DocBlock, i: number, snap: DocSnapshot, opts: { signatureDataUrl?: string | null; interactive?: boolean }) {
  const v = snap.values;
  switch (b.type) {
    case "heading": return `<h3>${esc(fill(b.text, v))}</h3>`;
    case "text": return `<p>${esc(fill(b.text, v))}</p>`;
    case "fields": return `${b.title ? `<h3>${esc(b.title)}</h3>` : ""}<div class="grid">${b.fields.map((k) => `<div><b>${esc(MERGE_FIELDS[k]?.label ?? k)}</b><span>${esc(v[k] ?? "")}</span></div>`).join("")}</div>`;
    case "checkbox": {
      const checked = snap.answers[b.id];
      return opts.interactive
        ? `<label class="cb"><input type="checkbox" data-id="${esc(b.id)}" ${b.required ? "data-required" : ""}> <span>${esc(fill(b.label, v))}${b.required ? " *" : ""}</span></label>`
        : `<div class="cb"><span class="box">${checked ? "✓" : ""}</span><span>${esc(fill(b.label, v))}</span></div>`;
    }
    case "signature": return `<div class="sig"><div class="line">${opts.signatureDataUrl ? `<img src="${esc(opts.signatureDataUrl)}" alt="Signature">` : ""}</div><small>${esc(b.label)}${snap.signerName ? ` · ${esc(snap.signerName)}` : ""}${snap.signedAt ? ` · ${esc(new Date(snap.signedAt).toLocaleString("en-US"))}` : ""}</small></div>`;
    case "employee": return `<div class="sig"><small>${esc(b.label)}: <b>${esc(snap.employee ?? v["employee.name"] ?? "")}</b> · ${esc(v["today"] ?? "")}</small></div>`;
    case "charges": {
      const rows = folioRows(snap.folio ?? [], b.taxesSeparate);
      if (!rows.length) return `<p><i>No charges yet.</i></p>`;
      return `<table><thead><tr><th>Date</th><th>Description</th><th class="r">Charges</th><th class="r">Credits</th></tr></thead><tbody>${rows.map((r) =>
        `<tr><td>${esc(r.date)}</td><td>${esc(r.description)}</td><td class="r">${r.amountCents > 0 ? usd(r.amountCents) : ""}</td><td class="r">${r.amountCents < 0 ? usd(-r.amountCents) : ""}</td></tr>`).join("")}</tbody></table>`;
    }
    case "totals": {
      const t = folioTotals(snap.folio ?? []);
      return `<table><tbody><tr class="tot"><td>Total charges</td><td class="r">${usd(t.charges)}</td></tr><tr class="tot"><td>Payments and credits</td><td class="r">${usd(t.credits)}</td></tr><tr class="tot"><td>Balance due</td><td class="r">${usd(t.balance)}</td></tr></tbody></table>`;
    }
    case "payment": {
      const p = snap.payment;
      if (!p) return "";
      const rows: [string, string][] = [["Date", p.date], ["Type", p.type === "sale" ? "Sale" : p.type === "capture" ? "Card capture" : p.type[0]!.toUpperCase() + p.type.slice(1)], ["Method", p.card ?? p.method], ["Amount", usd(p.amountCents)], ["Approval", p.authCode ?? ""], ["Reference", p.reference ?? ""], ["Terminal", [p.terminal, p.station].filter(Boolean).join(" · ")], ["Status", p.status]];
      return `<div class="grid">${rows.filter(([, x]) => x).map(([k, x]) => `<div><b>${esc(k)}</b><span>${esc(x)}</span></div>`).join("")}</div>`;
    }
  }
  void i;
  return "";
}

export function checkContent(c: DocContent) {
  const ids = new Set<string>();
  for (const b of c.blocks) {
    if (b.type === "checkbox") { if (ids.has(b.id)) throw new Error(`Two checkboxes use the id "${b.id}"`); ids.add(b.id); }
    if (b.type === "fields") for (const f of b.fields) if (!MERGE_FIELDS[f]) throw new Error(`Unknown field "${f}"`);
  }
}
