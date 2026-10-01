/**
 * Reads the PDF417 barcode on the back of US and Canadian driver's
 * licenses and ID cards (AAMVA DL/ID Card Design Standard, versions 1–10).
 *
 * A 2D scanner in keyboard mode "types" this text into OnePMS. Only the
 * fields a hotel needs are kept. Staff always review the result before it
 * is saved.
 */

export interface IdFields {
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  dateOfBirth: string | null; // YYYY-MM-DD
  address: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
  idType: string | null; // DL | STATEID | PASSPORT ...
  idNumber: string | null;
  issuingRegion: string | null;
  issuedOn: string | null;
  expiresOn: string | null;
  sex: string | null;
  eyeColor?: string | null;
  height?: string | null;
  documentDiscriminator?: string | null;
}

export const emptyFields = (): IdFields => ({
  firstName: null, middleName: null, lastName: null, dateOfBirth: null, address: null, city: null, region: null, postalCode: null,
  country: null, idType: null, idNumber: null, issuingRegion: null, issuedOn: null, expiresOn: null, sex: null,
});

const clean = (v: string | undefined) => {
  const t = v?.replace(/\s+/g, " ").trim();
  return t && !/^(NONE|UNAVL|UNKNOWN)$/i.test(t) ? t : null;
};
const title = (v: string | null) => (v ? v.toLowerCase().replace(/(^|[\s'-])[a-z]/g, (m) => m.toUpperCase()) : null);

/** MMDDCCYY (US) or CCYYMMDD (Canada) → YYYY-MM-DD. */
function aamvaDate(v: string | undefined, canada: boolean): string | null {
  const d = v?.replace(/\D/g, "");
  if (!d || d.length !== 8) return null;
  const [y, m, day] = canada || /^(19|20)\d{2}(0[1-9]|1[0-2])/.test(d) && !/^(0[1-9]|1[0-2])/.test(d)
    ? [d.slice(0, 4), d.slice(4, 6), d.slice(6, 8)]
    : [d.slice(4, 8), d.slice(0, 2), d.slice(2, 4)];
  const iso = `${y}-${m}-${day}`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/** Element codes a license barcode can carry (AAMVA 2000–2020). */
const CODES = ("DCA DCB DCD DBA DCS DAC DAD DBD DBB DBC DAY DAU DAG DAH DAI DAJ DAK DAQ DCF DCG DDE DDF DDG DAZ DCI DCJ DCK DBN DBG DBS DCU DCE " +
  "DCL DDA DDB DDC DDD DAW DAX DDH DDI DDJ DDK DDL DAA DAB DAE DAF DAL DAM DAN DAO DAP DAR DAS DAT DAV DBE DBF DBH DBI DBJ DBK DBL DBM DBO " +
  "DBP DBQ DBR DCH DCM DCN DCO DCP DCQ DCR DCT DCV").split(" ");

/**
 * The barcode text with no line breaks ("...DLDAQX123DCSDOEDACJANE..."):
 * each known element code starts a new field. A code counts only the first
 * time it appears, so a value like "DAQUINO" after DAQ isn't split again.
 */
function splitRunTogether(text: string): Record<string, string> {
  const body = text.replace(/[\n\x1d\x1e]/g, "");
  const start = body.search(/(?:DL|ID)(?=D[A-Z]{2})/);
  const s = start >= 0 ? body.slice(start + 2) : body;
  const re = new RegExp(`(${CODES.join("|")})`, "g");
  const seen = new Set<string>();
  const marks: { code: string; at: number }[] = [];
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (seen.has(m[1]!)) continue;
    // Never split inside a fixed 8-digit date.
    const prev = marks.at(-1);
    if (prev && /^(DBA|DBB|DBD|DDB|DDC|DDH|DDI|DDJ)$/.test(prev.code) && m.index - (prev.at + 3) < 8) continue;
    seen.add(m[1]!);
    marks.push({ code: m[1]!, at: m.index });
  }
  const out: Record<string, string> = {};
  marks.forEach((k, i) => { out[k.code] = s.slice(k.at + 3, marks[i + 1]?.at ?? s.length); });
  // Some scanners append the jurisdiction's own subfile ("ZMZMA...") to the last field.
  for (const k of Object.keys(out)) out[k] = out[k]!.replace(/Z[A-Z]Z[A-Z][A-Z].*$/, "");
  return out;
}

/** True when the text looks like an AAMVA barcode. */
export const looksLikeAamva = (raw: string) => /ANSI ?\d{6}/.test(raw) || /(^|[\n\r\x1e])DAQ/.test(raw) || /\bDCS/.test(raw);

export function parseAamva(raw: string): IdFields {
  const text = raw.replace(/\r\n?/g, "\n").replace(/\x1e/g, "\n");
  const el: Record<string, string> = {};
  const lines = text.split("\n");
  for (let line of lines) {
    // The header line runs straight into the first element: "...DL00410278ZV03190008DLDAQ123..."
    const sub = line.match(/(?:DL|ID)(D[A-Z]{2})/);
    if (/ANSI/.test(line) && sub?.index != null) line = line.slice(sub.index + 2);
    const m = line.match(/^(D[A-Z]{2}|Z[A-Z]{2})(.*)$/);
    if (m && !(m[1]! in el)) el[m[1]!] = m[2]!;
  }
  // Scanner set to drop line breaks: everything arrived as one long line. Split on the element codes instead.
  if (Object.keys(el).length < 4 || /D(CS|AC|BB|BA|AG)/.test(el.DAQ ?? "")) Object.assign(el, splitRunTogether(text));
  const canada = el.DCG?.trim() === "CAN";
  const f = emptyFields();

  // Names: v2+ has DCS (last), DAC/DCT (first), DAD (middle); v1 has DAA "LAST,FIRST,MIDDLE".
  if (el.DCS || el.DAB) {
    f.lastName = title(clean(el.DCS ?? el.DAB));
    const first = clean(el.DAC ?? el.DCT);
    const parts = first?.split(/[ ,]+/) ?? [];
    f.firstName = title(parts[0] ?? null);
    f.middleName = title(clean(el.DAD) ?? (parts.slice(1).join(" ") || null));
  } else if (el.DAA) {
    const [last, first, middle] = el.DAA.split(/[,$]/).map((x) => x.trim());
    f.lastName = title(clean(last)); f.firstName = title(clean(first)); f.middleName = title(clean(middle));
  }
  f.dateOfBirth = aamvaDate(el.DBB, canada);
  f.expiresOn = aamvaDate(el.DBA, canada);
  f.issuedOn = aamvaDate(el.DBD, canada);
  f.address = title(clean([el.DAG, el.DAH].filter(Boolean).join(", ")));
  f.city = title(clean(el.DAI));
  f.region = clean(el.DAJ)?.toUpperCase() ?? null;
  const zip = clean(el.DAK)?.replace(/\s/g, "") ?? null;
  f.postalCode = zip && /^\d{9}$/.test(zip) ? (zip.endsWith("0000") ? zip.slice(0, 5) : `${zip.slice(0, 5)}-${zip.slice(5)}`) : zip;
  f.country = canada ? "CA" : el.DCG?.trim() === "USA" || !el.DCG ? "US" : clean(el.DCG);
  f.idNumber = clean(el.DAQ)?.replace(/\s/g, "") ?? null;
  f.sex = el.DBC?.trim() === "1" ? "M" : el.DBC?.trim() === "2" ? "F" : el.DBC?.trim() === "9" ? "X" : null;
  // The subfile type says whether it's a license or an ID card; the issuer is usually the address state.
  f.idType = /(^|\n)[^\n]*ANSI[^\n]*ID(D[A-Z]{2})/.test(text) || /\nID\d{8}/.test(text) ? "STATEID" : "DL";
  f.issuingRegion = f.region;
  f.eyeColor = clean(el.DAY);
  f.height = clean(el.DAU);
  f.documentDiscriminator = clean(el.DCF);
  return f;
}

/**
 * Is this really a driver's license / ID card barcode? Other PDF417 codes
 * (boarding passes, shipping labels) must not become a guest profile.
 * Needs at least 4 of: AAMVA header, first name, last name, ID number,
 * date of birth, state.
 */
export function validateAamva(raw: string, f: IdFields = parseAamva(raw)) {
  const score = [/ANSI ?\d{6}|AAMVA/.test(raw), !!f.firstName, !!f.lastName, !!f.idNumber, !!f.dateOfBirth, !!f.region].filter(Boolean).length;
  return { ok: score >= 4, score, fields: f };
}

/** A realistic test license (fictional person), used by Test mode scanners. */
export function sampleAamva(i = 0) {
  const people = [
    { last: "RIVERA", first: "MARIA", mid: "ELENA", dob: "04121988", exp: "04122029", street: "1420 ELM ST", city: "FLORISSANT", st: "MO", zip: "630310000", num: "R123456789", sex: "2" },
    { last: "CARTER", first: "JAMES", mid: "LEE", dob: "11031975", exp: "11032025", street: "88 PINE AVE APT 4", city: "ST LOUIS", st: "MO", zip: "631100000", num: "C987654321", sex: "1" },
    { last: "NGUYEN", first: "ANH", mid: "", dob: "07222007", exp: "07222030", street: "501 OAK DR", city: "BRIDGETON", st: "MO", zip: "630440000", num: "N555000111", sex: "1" },
  ];
  const p = people[i % people.length]!;
  return [
    "@", "\x1e", "ANSI 636030090002DL00410278ZM03190008DLDAQ" + p.num,
    `DCS${p.last}`, `DAC${p.first}`, `DAD${p.mid || "NONE"}`, `DBD01012022`, `DBB${p.dob}`, `DBA${p.exp}`, `DBC${p.sex}`,
    `DAG${p.street}`, `DAI${p.city}`, `DAJ${p.st}`, `DAK${p.zip}`, "DCGUSA", "DCFTEST0000001",
  ].join("\n");
}
