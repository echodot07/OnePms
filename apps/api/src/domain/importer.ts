/**
 * Previous-PMS import: CSV parsing, column matching, and row checks.
 * Nothing here writes to the database; see routes/imports.ts for that.
 */

// ---------------------------------------------------------------- CSV

/** RFC 4180 CSV: quotes, doubled quotes, commas and newlines inside quotes, BOM. */
export function parseCsv(text: string): { headers: string[]; rows: Record<string, string>[] } {
  const src = text.replace(/^﻿/, "");
  const records: string[][] = [];
  let field = "", row: string[] = [], inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inQuotes) {
      if (c === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((v) => v.trim() !== "")) records.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v.trim() !== "")) records.push(row);
  if (!records.length) return { headers: [], rows: [] };
  const seen = new Map<string, number>();
  const headers = records[0]!.map((h) => {
    const base = h.trim() || "Column";
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
  const rows = records.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? "").trim()])));
  return { headers, rows };
}

/**
 * the previous PMS's printed reports (Guest Name List, In-House…) saved as CSV name their
 * columns after the report's text boxes ("guestNameDataTextBox") and repeat
 * each title ("Guest Name") in its own "…CaptionTextBox" column on every row.
 * Here each data column gets its printed title, and label-only columns are
 * dropped. Other files come back unchanged.
 */
export function readableReportColumns(headers: string[], rows: Record<string, string>[]): { headers: string[]; rows: Record<string, string>[]; report: boolean } {
  const isReport = headers.filter((h) => /(caption|data\d*)textbox$/i.test(h)).length >= 3;
  if (!isReport) return { headers, rows, report: false };
  const constant = (h: string) => new Set(rows.map((r) => r[h] ?? "")).size <= 1;
  const first = (h: string) => rows.find((r) => r[h])?.[h] ?? "";
  // "arrDateCaptionTextBox" → "arrdate"; "txtAutotag" → "autotag" (its caption lives in the column itself).
  const key = (h: string) => h.replace(/^txt(data)?/i, "").replace(/(caption|data\d*)?textbox$/i, "").toLowerCase();
  const captions = new Map<string, string>();
  for (const h of headers) {
    if (!constant(h) || !first(h)) continue;
    if (/captiontextbox$/i.test(h) || (/^txt/i.test(h) && !/^txtdata/i.test(h))) captions.set(key(h), first(h).replace(/:$/, "").trim());
  }
  const words = (h: string) => h.replace(/^txt(data)?/i, "").replace(/(data\d*)?textbox$/i, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").trim().replace(/^./, (c) => c.toUpperCase());
  const PHONE = /^\+?[\d\s().-]{10,}$/;
  const seen = new Map<string, number>();
  const rename: [string, string][] = [];
  for (const h of headers) {
    const isData = /data\d*textbox$/i.test(h) || /^txtdata/i.test(h);
    const k = key(h);
    let label: string | null = null;
    if (isData) {
      const byPrefix = [...captions.keys()].filter((c) => c && k.startsWith(c)).sort((a, b) => b.length - a.length)[0];
      label = captions.get(k) ?? (byPrefix ? captions.get(byPrefix)! : null) ?? words(h);
      if (/data2textbox$/i.test(h)) label += " 2";
    } else if (!constant(h)) {
      // An unnamed text box with real values: name it by what's in it.
      const vals = rows.map((r) => r[h] ?? "").filter(Boolean);
      label = vals.length && vals.filter((v) => PHONE.test(v)).length >= vals.length * 0.8 ? "Phone Number" : `${h} (no title)`;
    }
    if (!label) continue; // report titles, totals, printed date…
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    rename.push([h, n === 1 ? label : `${label} (${n})`]);
  }
  return {
    report: true,
    headers: rename.map(([, to]) => to),
    rows: rows.map((r) => Object.fromEntries(rename.map(([from, to]) => [to, r[from] ?? ""]))),
  };
}

// ---------------------------------------------------------------- Values

/** Accepts 2026-09-25, 9/25/2026, 09/25/26, "Friday 9/25/2026", 25/09/2026 (with DMY). */
export function parseDate(v: string, order: "MDY" | "DMY" | "YMD" = "MDY"): string | null {
  const s = v.replace(/^[A-Za-z]+,?\s+/, "").trim();
  if (!s) return null;
  let y: number, m: number, d: number;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  const slash = s.match(/^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})/);
  if (iso) { y = +iso[1]!; m = +iso[2]!; d = +iso[3]!; }
  else if (slash) {
    const [a, b, c] = [+slash[1]!, +slash[2]!, +slash[3]!];
    if (slash[1]!.length === 4 || order === "YMD") { y = a; m = b; d = c; }
    else if (order === "DMY") { d = a; m = b; y = c; }
    else { m = a; d = b; y = c; }
    if (y < 100) y += 2000;
  } else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/** "$1,234.56", "(12.00)", "-12" → cents. */
export function parseMoney(v: string): number | null {
  const s = v.trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || s.includes("-");
  const num = Number(s.replace(/[()$,\s-]/g, ""));
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100) * (neg ? -1 : 1);
}

const yes = (v: string) => /^(y|yes|true|1|x)$/i.test(v.trim());
const yesNo = (v: string) => (/^(y|yes|true|1|x)$/i.test(v.trim()) ? true : /^(n|no|false|0)$/i.test(v.trim()) ? false : null);

/**
 * The previous PMS puts its own number and the SHR number in one cell:
 * "PMS 30684\nMSICI L7HZ8LM77R/1" → 30684 + L7HZ8LM77R.
 */
export function splitConfirmation(v: string): { confirmation: string; crs: string | null } {
  const lines = v.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { confirmation: "", crs: null };
  const confirmation = lines[0]!.replace(/^PMS\s+/i, "").trim();
  const crsLine = lines.slice(1).find((l) => /^[A-Z0-9]{2,8}\s+\S+/i.test(l));
  const crs = crsLine ? crsLine.split(/\s+/)[1]!.replace(/\/\d+$/, "") : null;
  return { confirmation, crs };
}

/** "JOHN smith" → "John Smith". Words already in mixed case ("McDonald") are left alone. */
export function fixNameCase(v: string) {
  return v.replace(/\s+/g, " ").trim().split(" ").map((w) => {
    if (!/[a-z]/i.test(w) || (w !== w.toUpperCase() && w !== w.toLowerCase())) return w;
    if (/^(ii|iii|iv)$/i.test(w)) return w.toUpperCase();
    return w.toLowerCase().replace(/(^|[-'])([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());
  }).join(" ");
}

/** Columns holding previous-PMS codes that the owner matches to OnePMS codes. */
export const CODED: Record<string, string> = { rateCode: "rate_plan", source: "source", paymentType: "payment_type", holdType: "hold_type" };

/** Suggests the OnePMS code for a previous-PMS value (owner can change it). */
export function suggestValue(raw: string, options: { code: string; name: string }[]) {
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const alias: Record<string, string> = { mstr: "mc", mastercard: "mc", amx: "amex", discover: "disc" };
  const k = alias[n(raw)] ?? n(raw);
  if (!k) return "";
  return options.find((o) => n(o.code) === k || n(o.name) === k)?.code
    ?? options.find((o) => k.length >= 4 && n(o.name).startsWith(k))?.code ?? "";
}

/** Previous-PMS status text → OnePMS status (only upcoming and in-house get imported). */
export function mapStatus(v: string): "confirmed" | "checked_in" | "checked_out" | "cancelled" | "no_show" | null {
  const s = v.toLowerCase().replace(/[^a-z ]/g, " ");
  if (!s.trim()) return "confirmed";
  if (/no ?show/.test(s)) return "no_show";
  if (/cancel/.test(s)) return "cancelled";
  if (/in ?house|checked in|check in|occupied/.test(s)) return "checked_in";
  if (/due ?out|stay ?over/.test(s)) return "checked_in";
  if (/checked out|check out|departed|out$/.test(s)) return "checked_out";
  if (/reserv|confirm|guarant|due in|arriv|booked|tentative|6pm/.test(s)) return "confirmed";
  return null;
}

// ---------------------------------------------------------------- Fields

export type Entity = "guests" | "reservations";
type Field = { key: string; label: string; required?: boolean; synonyms: string[] };

export const FIELDS: Record<Entity, Field[]> = {
  guests: [
    { key: "externalId", label: "Previous PMS guest / profile ID", synonyms: ["guest id", "profile id", "profile #", "guest #", "id"] },
    { key: "lastName", label: "Last name", required: true, synonyms: ["last name", "last", "surname", "guest last name"] },
    { key: "firstName", label: "First name", required: true, synonyms: ["first name", "first", "given name", "guest first name"] },
    { key: "fullName", label: "Full name (\"Last, First\")", synonyms: ["guest name", "name", "guest"] },
    { key: "email", label: "Email", synonyms: ["email", "e-mail", "email address"] },
    { key: "phone", label: "Phone", synonyms: ["phone", "telephone", "phone number", "mobile", "cell"] },
    { key: "address", label: "Address", synonyms: ["address", "address 1", "address1", "street"] },
    { key: "city", label: "City", synonyms: ["city"] },
    { key: "region", label: "State", synonyms: ["state", "state/prov", "province", "st"] },
    { key: "postalCode", label: "ZIP / postal code", synonyms: ["zip", "postal code", "zip code", "postal"] },
    { key: "country", label: "Country", synonyms: ["country"] },
    { key: "companyName", label: "Company", synonyms: ["company", "company name", "corporate"] },
    { key: "notes", label: "Notes", synonyms: ["notes", "comments", "remarks"] },
    { key: "doNotRent", label: "Do not rent (Y/N)", synonyms: ["dnr", "do not rent", "do not rent flag"] },
    { key: "doNotRentReason", label: "Do-not-rent reason", synonyms: ["dnr reason", "do not rent reason"] },
  ],
  reservations: [
    { key: "confirmation", label: "Previous PMS confirmation #", required: true, synonyms: ["confirmation", "confirmation #", "confirmation number", "conf", "conf #", "conf no", "reservation #", "res #", "reservation number"] },
    { key: "crsConfirmation", label: "SHR confirmation # (if in its own column)", synonyms: ["crs confirmation", "crs #", "crs conf", "shr confirmation", "shr #"] },
    { key: "lastName", label: "Guest last name", required: true, synonyms: ["last name", "last", "guest last name"] },
    { key: "firstName", label: "Guest first name", required: true, synonyms: ["first name", "first", "guest first name"] },
    { key: "fullName", label: "Guest full name (\"Last, First\")", synonyms: ["guest name", "name", "guest"] },
    { key: "email", label: "Email", synonyms: ["email", "e-mail"] },
    { key: "phone", label: "Phone", synonyms: ["phone", "telephone", "mobile"] },
    { key: "arrival", label: "Arrival date", required: true, synonyms: ["arrival", "arrival date", "arrive", "check in", "check-in", "in date"] },
    { key: "departure", label: "Departure date", required: true, synonyms: ["departure", "departure date", "depart", "check out", "check-out", "out date"] },
    { key: "roomType", label: "Room type code", required: true, synonyms: ["room type", "type", "room type code", "rm type"] },
    { key: "room", label: "Room number", synonyms: ["room", "room number", "room #", "rm", "rm #"] },
    { key: "status", label: "Status", synonyms: ["status", "reservation status", "res status"] },
    { key: "adults", label: "Adults", synonyms: ["adults", "adult", "# adults", "ad co cu", "ad"] },
    { key: "children", label: "Children", synonyms: ["children", "child", "kids", "child over", "co cu"] },
    { key: "rate", label: "Nightly rate", synonyms: ["rate", "nightly rate", "room rate", "rate amount"] },
    { key: "rateCode", label: "Rate code", synonyms: ["rate code", "rate plan", "rate type", "current rate code"] },
    { key: "balance", label: "Folio balance (in-house)", synonyms: ["balance", "folio balance", "balance due", "amount due"] },
    { key: "source", label: "Source", synonyms: ["source", "res source", "booking source", "corporate profile", "corp profile"] },
    { key: "market", label: "Market", synonyms: ["market", "market segment", "current mkt seg", "mkt seg"] },
    { key: "holdType", label: "Hold type", synonyms: ["hold", "hold type", "guarantee", "guarantee type"] },
    { key: "paymentType", label: "Pay by", synonyms: ["pay by", "payment type", "payment method", "method of payment"] },
    { key: "payDue", label: "Next payment due", synonyms: ["pay due", "payment due", "next payment due"] },
    { key: "jonasFolio", label: "Previous PMS folio #", synonyms: ["folio #", "folio", "folio number", "folio no"] },
    { key: "comments", label: "Comments", synonyms: ["comments", "notes", "remarks", "special requests"] },
    { key: "licensePlate", label: "License plate", synonyms: ["license plate", "license plate #", "plate", "license"] },
    { key: "taxExempt", label: "Tax exempt (compared only)", synonyms: ["exempt", "tax exempt"] },
  ],
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9#]/g, " ").replace(/\s+/g, " ").trim();

/** Best guess: exact synonym match first, then whole words inside the header. */
export function suggestMapping(entity: Entity, headers: string[], sample: Record<string, string>[] = []) {
  const used = new Set<string>();
  const out: Record<string, string> = {};
  // Exact titles for every field first, so "Current Rate Code" isn't taken by "Rate" on a partial match.
  for (const exact of [true, false]) {
    for (const f of FIELDS[entity]) {
      if (out[f.key]) continue;
      const syn = f.synonyms.map(norm);
      const hit = headers.find((h) => !used.has(h) && (exact ? syn.includes(norm(h)) : syn.some((x) => x.length > 3 && ` ${norm(h)} `.includes(` ${x} `))));
      if (hit) { out[f.key] = hit; used.add(hit); }
    }
  }
  // A "Name" column only matters when first/last aren't separate.
  if (out.firstName && out.lastName) delete out.fullName;
  // the previous PMS's "Rate" column can hold codes (MBAR) instead of amounts.
  if (out.rate && !out.rateCode) {
    const vals = sample.map((r) => (r[out.rate!] ?? "").trim()).filter(Boolean);
    if (vals.length && vals.filter((v) => parseMoney(v) == null).length > vals.length / 2) { out.rateCode = out.rate; delete out.rate; }
  }
  return out;
}

export interface CheckOptions {
  dateOrder: "MDY" | "DMY" | "YMD"; roomTypeCodes: Set<string>; roomNumbers: Set<string>; businessDate: string;
  fixNameCase?: boolean;
  /** Long-stay tax exemption starts after this many nights (for comparing the previous PMS's Exempt column). */
  exemptAfterNights?: number | null;
}

/** Turns one CSV row into clean values, or a list of problems. */
export function checkRow(entity: Entity, raw: Record<string, string>, mapping: Record<string, string>, o: CheckOptions) {
  const get = (k: string) => (mapping[k] ? (raw[mapping[k]!] ?? "").trim() : "");
  const errors: string[] = [];
  /** Worth a look but not blocking. */
  const notes: string[] = [];
  let first = get("firstName"), last = get("lastName");
  if ((!first || !last) && get("fullName")) {
    const full = get("fullName");
    if (full.includes(",")) { const [l, f] = full.split(",", 2); last ||= l!.trim(); first ||= (f ?? "").trim(); }
    else { const parts = full.split(/\s+/); first ||= parts.slice(0, -1).join(" "); last ||= parts.at(-1) ?? ""; }
  }
  if (o.fixNameCase) { first = fixNameCase(first); last = fixNameCase(last); }
  if (!last) errors.push("missing last name");
  if (!first) errors.push("missing first name");
  const email = get("email").toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) errors.push(`email "${email}" doesn't look right`);
  const guest = {
    firstName: first, lastName: last, email: email || null, phone: get("phone") || null,
    address: get("address") || null, city: get("city") || null, region: get("region") || null,
    postalCode: get("postalCode") || null, country: (get("country") || "US").slice(0, 2).toUpperCase(),
    companyName: get("companyName") || null, notes: get("notes") || null,
    isDoNotRent: yes(get("doNotRent")), doNotRentReason: get("doNotRentReason") || (yes(get("doNotRent")) ? "Imported from previous PMS" : null),
    externalRef: get("externalId") || null,
  };
  if (entity === "guests") return { errors, notes, value: { guest }, skip: null as string | null };

  const conf = splitConfirmation(get("confirmation"));
  const confirmation = conf.confirmation;
  const crsConfirmation = get("crsConfirmation").replace(/\/\d+$/, "") || conf.crs;
  if (!confirmation) errors.push("missing confirmation number");
  const arrival = parseDate(get("arrival"), o.dateOrder);
  const departure = parseDate(get("departure"), o.dateOrder);
  if (!arrival) errors.push(`arrival "${get("arrival")}" isn't a date`);
  if (!departure) errors.push(`departure "${get("departure")}" isn't a date`);
  if (arrival && departure && departure <= arrival) errors.push("departure is not after arrival");
  const roomType = get("roomType").toUpperCase();
  if (!o.roomTypeCodes.has(roomType)) errors.push(`room type "${get("roomType")}" isn't set up in OnePMS`);
  const room = get("room").replace(/^0+/, "");
  if (room && !o.roomNumbers.has(room)) errors.push(`room "${room}" doesn't exist`);
  const status = mapStatus(get("status"));
  if (!status) errors.push(`status "${get("status")}" not understood`);
  const num = (k: string, def: number) => { const v = get(k); if (!v) return def; const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 12) { errors.push(`${k} "${v}" isn't a number`); return def; } return n; };
  // The previous PMS prints guests as "Ad / CO / CU" ("2 / 1 / 0") or children as "CO/CU" ("1/0").
  const parts = (k: string) => { const m = get(k).match(/^(\d+)\s*\/\s*(\d+)(?:\s*\/\s*(\d+))?$/); return m ? [+m[1]!, +m[2]!, +(m[3] ?? 0)] : null; };
  const adultParts = parts("adults"), childParts = mapping.children !== mapping.adults ? parts("children") : null;
  const adults = Math.max(1, adultParts ? Math.min(12, adultParts[0]!) : num("adults", 1));
  const children = childParts ? Math.min(12, childParts[0]! + childParts[1]!) : adultParts && !mapping.children ? Math.min(12, adultParts[1]! + adultParts[2]!) : num("children", 0);
  const rateCents = get("rate") ? parseMoney(get("rate")) : null;
  if (get("rate") && (rateCents == null || rateCents < 0)) errors.push(`rate "${get("rate")}" isn't an amount`);
  const balanceCents = get("balance") ? parseMoney(get("balance")) : null;
  if (get("balance") && balanceCents == null) errors.push(`balance "${get("balance")}" isn't an amount`);

  let skip: string | null = null;
  if (status && status !== "confirmed" && status !== "checked_in") skip = `${status.replace("_", " ")} (history is kept in your previous PMS)`;
  if (!skip && status === "confirmed" && arrival && arrival < o.businessDate) {
    if (departure && departure <= o.businessDate) skip = "past stay";
    else errors.push(`arrival ${arrival} is before today's business date (check in or mark it in your previous PMS first)`);
  }
  if (!skip && status === "checked_in") {
    if (!room) errors.push("in-house guest needs a room number");
    if (departure && departure <= o.businessDate) errors.push(`in-house guest's departure ${departure} has already passed`);
  }
  const payDue = get("payDue") ? parseDate(get("payDue"), o.dateOrder) : null;
  if (get("payDue") && !payDue) notes.push(`pay-due "${get("payDue")}" isn't a date, left empty`);

  // the previous PMS's Exempt flag vs. OnePMS's rule (tax-free from night N+1), for tonight.
  const jonasExempt = yesNo(get("taxExempt"));
  if (jonasExempt != null && o.exemptAfterNights && arrival && status === "checked_in" && !skip) {
    const nightTonight = Math.round((Date.parse(o.businessDate) - Date.parse(arrival)) / 86_400_000) + 1;
    const ours = nightTonight > o.exemptAfterNights;
    if (ours !== jonasExempt) {
      notes.push(jonasExempt
        ? `Previous PMS says tax-exempt, but tonight is night ${nightTonight}: OnePMS charges tax until night ${o.exemptAfterNights + 1}`
        : `Previous PMS charges tax, but tonight is night ${nightTonight}: OnePMS will not (tax-free after ${o.exemptAfterNights} nights)`);
    }
  }
  return {
    errors, notes, skip,
    value: {
      guest, confirmation, crsConfirmation, arrival, departure, roomType, room: room || null, status, adults, children, rateCents,
      rateCode: get("rateCode") || null, balanceCents, source: get("source") || null, market: get("market") || null,
      holdType: get("holdType") || null, paymentType: get("paymentType") || null, payDue,
      jonasFolio: get("jonasFolio").replace(/^0+$/, "") || null, jonasExempt,
      comments: get("comments") || null, licensePlate: get("licensePlate") || null,
    },
  };
}
