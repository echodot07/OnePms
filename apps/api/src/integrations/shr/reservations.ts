/**
 * SHR → OnePMS reservations (OTA_HotelResNotifRQ, OTA_HotelResModifyNotifRQ,
 * OTA_CancelRQ): parse → map → apply through the SAME reservation services
 * the front desk uses (availability, inventory locks, restrictions record,
 * change history) → acknowledgement.
 *
 * TODO(SHR-DOCS): verify the exact ResStatus values SHR sends (Commit /
 * Book / Modify / Cancel), which UniqueID / ResID_Type carries the SHR
 * reservation id, the OTA confirmation and the cancellation number, whether
 * Rate@ExpireDate is exclusive, and where the booking source is sent.
 */
import { and, eq, or } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError, type AuthContext } from "../../auth.js";
import { writeAudit } from "../../audit.js";
import { addDays, nightsBetween } from "../../domain/dates.js";
import { businessDate } from "../../routes/auth.js";
import type { Ctx } from "../../app.js";
import {
  applySoldNightlyRates, cancelReservation, changeReservationDates, changeReservationRate, createReservation, moveReservation,
  parseCreateInput, parsePatchInput, updateReservationDetails,
} from "../../routes/reservations.js";
import { arr, attr, text, OTA_VERSION, otaTimestamp, type XmlNode } from "./xml.js";
import { resolveLookup, resolveRatePlan, resolveRoomType } from "./mappings.js";

export type Operation = "create" | "modify" | "cancel";

export interface ShrReservation {
  operation: Operation;
  resStatus: string | null;
  hotelCode: string | null;
  externalId: string | null;
  crsConfirmation: string | null;
  otaConfirmation: string | null;
  channelConfirmation: string | null;
  cancellationNumber: string | null;
  createdAt: string | null;
  roomTypeCode: string | null;
  ratePlanCode: string | null;
  arrival: string | null;
  departure: string | null;
  adults: number;
  children: number;
  nightly: Record<string, number>;
  currency: string | null;
  totalBeforeTaxCents: number | null;
  totalAfterTaxCents: number | null;
  taxCents: number | null;
  guest: { firstName: string | null; lastName: string | null; email: string | null; phone: string | null; address: string | null; city: string | null; state: string | null; postalCode: string | null; country: string | null };
  sourceCode: string | null;
  marketCode: string | null;
  guaranteeCode: string | null;
  /** Brand and last 4 only; the full number is never kept. */
  card: { brand: string | null; last4: string | null } | null;
  specialRequests: string | null;
  comments: string | null;
}

export interface MappingProblem { reason: string; code: string | null; detail: string }

// ---------------------------------------------------------------- Parse

const cents = (amount: string | null, decimals: string | null) => {
  if (amount == null || amount === "" || !Number.isFinite(Number(amount))) return null;
  const n = Number(amount);
  return decimals != null ? Math.round(n * 10 ** (2 - Number(decimals))) : Math.round(n * 100);
};
/** Follows child elements, taking the first when there are several. */
const dig = (o: unknown, ...path: string[]): XmlNode | undefined => {
  let cur: unknown = o;
  for (const k of path) cur = arr((cur as XmlNode | undefined)?.[k])[0];
  return cur && typeof cur === "object" ? (cur as XmlNode) : undefined;
};
const isoDate = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const texts = (v: unknown) => arr(v as XmlNode | XmlNode[]).map((x: any) => text(x?.Text ?? x)).filter(Boolean).join("\n") || null;

/** Finds a HotelCode anywhere in the payload (cancel messages may not carry BasicPropertyInfo). */
export function findHotelCode(o: unknown): string | null {
  if (!o || typeof o !== "object") return null;
  if (Array.isArray(o)) { for (const x of o) { const h = findHotelCode(x); if (h) return h; } return null; }
  const n = o as XmlNode;
  if (typeof n["@_HotelCode"] === "string" && n["@_HotelCode"]) return n["@_HotelCode"];
  for (const [k, v] of Object.entries(n)) if (!k.startsWith("@_")) { const h = findHotelCode(v); if (h) return h; }
  return null;
}

/** OTA_HotelResNotifRQ / OTA_HotelResModifyNotifRQ / OTA_CancelRQ → one reservation. */
export function parseShrReservation(bodyName: string, body: XmlNode): ShrReservation {
  if (bodyName === "OTA_CancelRQ") {
    const ids = arr(body.UniqueID);
    const res = ids.find((u: any) => attr(u, "Type") === "14") ?? ids[0];
    const cancel = ids.find((u: any) => attr(u, "Type") === "15");
    return {
      ...emptyReservation(), operation: "cancel", resStatus: "Cancel", hotelCode: findHotelCode(body),
      externalId: attr(res, "ID"), crsConfirmation: attr(res, "ID"), cancellationNumber: attr(cancel, "ID"),
    };
  }
  const list = bodyName === "OTA_HotelResModifyNotifRQ" ? arr((body.HotelResModifies as XmlNode)?.HotelResModify) : arr((body.HotelReservations as XmlNode)?.HotelReservation);
  if (list.length !== 1) throw new HttpError(400, `Expected one reservation per message, got ${list.length}`); // TODO(SHR-DOCS): verify SHR never batches reservations
  const r = list[0]!;
  const resStatus = attr(r, "ResStatus");
  const st = (resStatus ?? "").toLowerCase();
  const operation: Operation = bodyName === "OTA_HotelResModifyNotifRQ" || st === "modify" ? "modify" : st.startsWith("cancel") ? "cancel" : "create";

  const stays = arr((r.RoomStays as XmlNode)?.RoomStay);
  if (stays.length > 1) throw new HttpError(400, "Multi-room reservations aren't supported yet"); // TODO(SHR-DOCS): multi-room bookings
  const stay = (stays[0] ?? {}) as XmlNode;
  const global = (r.ResGlobalInfo ?? {}) as XmlNode;
  const roomRate = arr((stay.RoomRates as XmlNode)?.RoomRate)[0] as XmlNode | undefined;
  const roomType = arr((stay.RoomTypes as XmlNode)?.RoomType)[0] as XmlNode | undefined;
  const ratePlan = arr((stay.RatePlans as XmlNode)?.RatePlan)[0] as XmlNode | undefined;
  const span = (stay.TimeSpan ?? global.TimeSpan) as XmlNode | undefined;
  const arrival = isoDate(attr(span, "Start"));
  const departure = isoDate(attr(span, "End"));

  // Nightly prices. ExpireDate is treated as exclusive (the night of ExpireDate isn't included).
  const nightly: Record<string, number> = {};
  let currency: string | null = null;
  for (const rate of arr((roomRate?.Rates as XmlNode)?.Rate)) {
    const base = (rate as XmlNode).Base as XmlNode | undefined;
    const c = cents(attr(base, "AmountBeforeTax") ?? attr(base, "AmountAfterTax"), attr(base, "DecimalPlaces"));
    currency ??= attr(base, "CurrencyCode");
    const from = isoDate(attr(rate, "EffectiveDate")) ?? arrival;
    let to = isoDate(attr(rate, "ExpireDate")) ?? departure;
    if (!from || !to || c == null) continue;
    if (attr(rate, "ExpireDateExclusiveIndicator") === "false" || to === from) to = addDays(to, 1);
    for (const d of nightsBetween(from, to)) nightly[d] = c;
  }

  const counts = arr((stay.GuestCounts as XmlNode)?.GuestCount);
  const count = (code: string) => counts.filter((g: any) => attr(g, "AgeQualifyingCode") === code).reduce((a, g: any) => a + Number(attr(g, "Count") ?? 0), 0);

  const ids = arr((global.HotelReservationIDs as XmlNode)?.HotelReservationID);
  const idOf = (pred: (x: XmlNode) => boolean) => attr(ids.find((x: any) => pred(x)), "ResID_Value");
  const unique = arr(r.UniqueID);
  const externalId = attr(unique.find((u: any) => attr(u, "Type") === "14") ?? unique[0], "ID") ?? idOf((x) => attr(x, "ResID_Type") === "14");
  const crs = idOf((x) => attr(x, "ResID_Type") === "14") ?? externalId;
  const channelIdRow = ids.find((x: any) => !["14", "10", "15"].includes(attr(x, "ResID_Type") ?? "") || /expedia|booking|agoda|hotels/i.test(attr(x, "ResID_Source") ?? ""));

  const customer = dig(r, "ResGuests", "ResGuest", "Profiles", "ProfileInfo", "Profile", "Customer");
  const name = arr(customer?.PersonName)[0] as XmlNode | undefined;
  const address = arr(customer?.Address)[0] as XmlNode | undefined;
  const phone = arr(customer?.Telephone)[0] as XmlNode | undefined;
  const state = address?.StateProv as XmlNode | string | undefined;
  const country = address?.CountryName as XmlNode | string | undefined;

  const guaranteeEl = (stay.Guarantee ?? global.Guarantee) as XmlNode | undefined;
  const cardEl = ((arr((guaranteeEl?.GuaranteesAccepted as XmlNode)?.GuaranteeAccepted)[0] as XmlNode | undefined)?.PaymentCard) as XmlNode | undefined;
  const pan = (attr(cardEl, "CardNumber") ?? text((cardEl?.CardNumber as XmlNode | undefined)?.PlainText) ?? text(cardEl?.CardNumber) ?? "").replace(/\D/g, "");

  const source = arr((body.POS as XmlNode)?.Source)[0] as XmlNode | undefined;
  const channel = source?.BookingChannel as XmlNode | undefined;
  const company = channel?.CompanyName;
  const total = (stay.Total ?? global.Total) as XmlNode | undefined;
  const taxes = arr(((total?.Taxes as XmlNode)?.Tax)).reduce((a: number, t: any) => a + (cents(attr(t, "Amount"), attr(t, "DecimalPlaces")) ?? 0), 0);

  return {
    operation, resStatus,
    hotelCode: attr(stay.BasicPropertyInfo as XmlNode, "HotelCode") ?? attr(global.BasicPropertyInfo as XmlNode, "HotelCode") ?? findHotelCode(body),
    externalId, crsConfirmation: crs,
    otaConfirmation: channelIdRow ? attr(channelIdRow, "ResID_Value") : null,
    channelConfirmation: channelIdRow ? attr(channelIdRow, "ResID_Value") : null,
    cancellationNumber: idOf((x) => attr(x, "ResID_Type") === "15"),
    createdAt: attr(r, "CreateDateTime"),
    roomTypeCode: attr(roomType, "RoomTypeCode") ?? attr(roomRate, "RoomTypeCode"),
    ratePlanCode: attr(ratePlan, "RatePlanCode") ?? attr(roomRate, "RatePlanCode"),
    arrival, departure,
    adults: count("10") || (counts.length ? 0 : 1),
    children: count("8"),
    nightly, currency,
    totalBeforeTaxCents: cents(attr(total, "AmountBeforeTax"), attr(total, "DecimalPlaces")),
    totalAfterTaxCents: cents(attr(total, "AmountAfterTax"), attr(total, "DecimalPlaces")),
    taxCents: taxes || null,
    guest: {
      firstName: text(name?.GivenName), lastName: text(name?.Surname),
      email: text(arr(customer?.Email)[0]), phone: attr(phone, "PhoneNumber"),
      address: arr(address?.AddressLine).map((x) => text(x)).filter(Boolean).join(", ") || null,
      city: text(address?.CityName), state: typeof state === "string" ? state : attr(state, "StateCode") ?? text(state),
      postalCode: text(address?.PostalCode), country: typeof country === "string" ? country : attr(country, "Code") ?? text(country),
    },
    sourceCode: (typeof company === "object" ? attr(company as XmlNode, "Code") : null) ?? (typeof company === "string" ? company : null) ?? attr(channel, "Type") ?? attr(source?.RequestorID as XmlNode, "ID"),
    marketCode: attr(stay, "MarketCode") ?? attr(global, "MarketCode"),
    guaranteeCode: attr(guaranteeEl, "GuaranteeCode") ?? attr(guaranteeEl, "GuaranteeType"),
    card: cardEl ? { brand: attr(cardEl, "CardCode"), last4: pan ? pan.slice(-4) : null } : null,
    specialRequests: texts((stay.SpecialRequests as XmlNode)?.SpecialRequest ?? (global.SpecialRequests as XmlNode)?.SpecialRequest),
    comments: texts((stay.Comments as XmlNode)?.Comment ?? (global.Comments as XmlNode)?.Comment),
  };
}

function emptyReservation(): ShrReservation {
  return {
    operation: "create", resStatus: null, hotelCode: null, externalId: null, crsConfirmation: null, otaConfirmation: null, channelConfirmation: null,
    cancellationNumber: null, createdAt: null, roomTypeCode: null, ratePlanCode: null, arrival: null, departure: null, adults: 1, children: 0,
    nightly: {}, currency: null, totalBeforeTaxCents: null, totalAfterTaxCents: null, taxCents: null,
    guest: { firstName: null, lastName: null, email: null, phone: null, address: null, city: null, state: null, postalCode: null, country: null },
    sourceCode: null, marketCode: null, guaranteeCode: null, card: null, specialRequests: null, comments: null,
  };
}

// ---------------------------------------------------------------- Map

export interface MappedReservation {
  roomTypeId: string; roomTypeCode: string; ratePlanId: string; ratePlanCode: string;
  sourceCode: string | null; marketCode: string | null; guaranteeType: string | null;
  channel: (typeof s.channelCode.enumValues)[number];
  nightly: Record<string, number>;
  warnings: string[];
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const cut = (v: string | null, n: number) => (v ? v.slice(0, n) : null);

/** SHR codes → OnePMS records. Unknown codes are errors, never guesses. */
export async function mapShrReservation(db: Db, propertyId: string, r: ShrReservation): Promise<{ mapped: MappedReservation | null; problems: MappingProblem[] }> {
  const problems: MappingProblem[] = [];
  const warnings: string[] = [];
  if (!r.externalId) problems.push({ reason: "invalid_reservation", code: null, detail: "The SHR reservation id (UniqueID) is missing" });
  if (r.operation === "cancel") return { mapped: null, problems };
  if (!r.arrival || !r.departure || r.departure <= r.arrival) problems.push({ reason: "invalid_reservation", code: null, detail: `Arrival/departure dates are missing or invalid (${r.arrival ?? "?"} → ${r.departure ?? "?"})` });
  if (!r.guest.lastName || !r.guest.firstName) problems.push({ reason: "invalid_reservation", code: null, detail: "Guest first and last name are required" });
  if (r.adults < 1) problems.push({ reason: "invalid_reservation", code: null, detail: "At least one adult is required" });
  if (r.currency && r.currency !== "USD") problems.push({ reason: "invalid_reservation", code: r.currency, detail: `Currency ${r.currency} isn't the hotel's currency (USD)` }); // TODO(SHR-DOCS): multi-currency

  const room = r.roomTypeCode ? await resolveRoomType(db, propertyId, r.roomTypeCode) : null;
  if (!room) problems.push({ reason: "unknown_room_code", code: r.roomTypeCode, detail: r.roomTypeCode ? `SHR room code "${r.roomTypeCode}" isn't mapped to a OnePMS room type` : "No room type code in the reservation" });
  const rate = r.ratePlanCode ? await resolveRatePlan(db, propertyId, r.ratePlanCode, room?.code ?? null) : null;
  if (!rate) problems.push({ reason: "unknown_rate_code", code: r.ratePlanCode, detail: r.ratePlanCode ? `SHR rate code "${r.ratePlanCode}" isn't mapped to a OnePMS rate plan` : "No rate plan code in the reservation" });
  const sourceCode = r.sourceCode ? await resolveLookup(db, propertyId, "source", r.sourceCode) : null;
  if (r.sourceCode && !sourceCode) problems.push({ reason: "unknown_source", code: r.sourceCode, detail: `SHR source "${r.sourceCode}" isn't mapped to a reservation source` });
  const guaranteeType = r.guaranteeCode ? await resolveLookup(db, propertyId, "guarantee", r.guaranteeCode) : null;
  if (r.guaranteeCode && !guaranteeType) problems.push({ reason: "unknown_guarantee", code: r.guaranteeCode, detail: `SHR guarantee "${r.guaranteeCode}" isn't mapped to a hold type` });
  const marketCode = r.marketCode ? await resolveLookup(db, propertyId, "market", r.marketCode) : null;
  if (r.marketCode && !marketCode) warnings.push(`Market "${r.marketCode}" isn't mapped; saved without a market`);

  if (r.arrival && r.departure && r.departure > r.arrival) {
    const missing = nightsBetween(r.arrival, r.departure).filter((d) => r.nightly[d] == null);
    if (missing.length) warnings.push(`SHR sent no price for ${missing.join(", ")}; OnePMS's own rate is used for those nights`);
  }
  if (r.guest.email && !EMAIL.test(r.guest.email)) warnings.push(`Email "${r.guest.email}" isn't valid; not saved`);
  if (problems.length) return { mapped: null, problems };

  // TODO(SHR): confirm the source / BookingChannel code SHR sends for Google Hotels (free booking links) bookings.
  const channel = sourceCode === "EXPEDIA" ? "expedia" : sourceCode === "BOOKING" ? "booking_com" : /GOOGLE/i.test(`${sourceCode ?? ""} ${r.sourceCode ?? ""}`) ? "google" : /GDS/i.test(r.sourceCode ?? "") ? "gds" : "shr_brand";
  return {
    mapped: { roomTypeId: room!.roomTypeId, roomTypeCode: room!.code, ratePlanId: rate!.ratePlanId, ratePlanCode: rate!.code, sourceCode, marketCode, guaranteeType, channel, nightly: r.nightly, warnings },
    problems,
  };
}

const guestFields = (r: ShrReservation) => ({
  firstName: r.guest.firstName ?? undefined, lastName: r.guest.lastName ?? undefined,
  email: r.guest.email && EMAIL.test(r.guest.email) ? r.guest.email : null,
  phone: cut(r.guest.phone, 30), address: cut(r.guest.address, 300), city: cut(r.guest.city, 100),
  region: cut(r.guest.state, 50), postalCode: cut(r.guest.postalCode, 20),
  country: r.guest.country && r.guest.country.length === 2 ? r.guest.country.toUpperCase() : null,
});

// ---------------------------------------------------------------- Apply

const SHR_PERMISSIONS = ["reservation.create", "reservation.modify", "reservation.cancel", "reservation.move", "rate.override", "guest.edit", "guest.do_not_rent"];

/**
 * The SHR interface acts as its own OnePMS user (no password, no
 * membership, can't sign in), so every change shows "SHR Interface" and
 * carries the message id in the change history.
 */
export async function shrActor(db: Db, propertyId: string, origin: Record<string, unknown>): Promise<AuthContext> {
  const email = `shr-interface+${propertyId}@onepms.invalid`;
  let [user] = await db.select().from(s.users).where(eq(s.users.email, email));
  if (!user) [user] = await db.insert(s.users).values({ email, displayName: "SHR Interface", passwordHash: null, isActive: false }).onConflictDoNothing().returning();
  if (!user) [user] = await db.select().from(s.users).where(eq(s.users.email, email));
  return { sessionId: "shr-interface", user: user!, propertyId, roleName: "SHR Interface", permissions: new Set(SHR_PERMISSIONS), mfaSetupRequired: false, origin };
}

export async function findByExternalId(db: Db, propertyId: string, externalId: string) {
  const [r] = await db.select().from(s.reservations).where(and(eq(s.reservations.propertyId, propertyId),
    or(eq(s.reservations.externalReservationId, externalId), eq(s.reservations.crsConfirmation, externalId))));
  return r ?? null;
}

async function snapshot(db: Db, id: string) {
  const [r] = await db.select({ res: s.reservations, g: s.guests }).from(s.reservations).innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId)).where(eq(s.reservations.id, id));
  const [room] = await db.select({ rr: s.reservationRooms, type: s.roomTypes.code, rate: s.ratePlans.code }).from(s.reservationRooms)
    .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId)).innerJoin(s.ratePlans, eq(s.ratePlans.id, s.reservationRooms.ratePlanId))
    .where(and(eq(s.reservationRooms.reservationId, id), eq(s.reservationRooms.state, "active")));
  const nightly = room ? await db.select({ d: s.reservationNightlyRates.stayDate, c: s.reservationNightlyRates.amountCents }).from(s.reservationNightlyRates).where(eq(s.reservationNightlyRates.reservationRoomId, room.rr.id)) : [];
  return {
    status: r!.res.status, arrivalDate: r!.res.arrivalDate, departureDate: r!.res.departureDate, adults: r!.res.adults, children: r!.res.children,
    roomType: room?.type ?? null, ratePlan: room?.rate ?? null, nightly: Object.fromEntries(nightly.sort((a, b) => a.d.localeCompare(b.d)).map((n) => [n.d, n.c])),
    guest: { firstName: r!.g.firstName, lastName: r!.g.lastName, email: r!.g.email, phone: r!.g.phone },
    sourceCode: r!.res.sourceCode, guaranteeType: r!.res.guaranteeType, specialRequests: r!.res.specialRequests,
  };
}

export interface ApplyResult {
  outcome: "created" | "modified" | "cancelled" | "unchanged" | "already_cancelled" | "shadow";
  reservationId: string | null;
  confirmationNumber: string | null;
  before?: unknown;
  after?: unknown;
  steps: string[];
  warnings: string[];
}

/**
 * Applies one SHR reservation in ONE transaction (all or nothing). A
 * "new" reservation whose SHR id already exists updates it instead (so a
 * re-sent booking never makes a second reservation).
 */
export async function applyShrReservation(db: Db, o: {
  propertyId: string; r: ShrReservation; mapped: MappedReservation | null; environment: string; isTest: boolean; messageId: string; ip: string;
}): Promise<ApplyResult> {
  const { propertyId, r, mapped } = o;
  const origin = { source: "SHR", messageId: o.messageId, environment: o.environment, shrReservationId: r.externalId, ...(r.cancellationNumber ? { cancellationNumber: r.cancellationNumber } : {}) };
  const req = { ip: o.ip };
  return db.transaction(async (tx) => {
    const auth = await shrActor(tx, propertyId, origin);
    const [p] = await tx.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    const bd = await businessDate({ db: tx } as unknown as Ctx, propertyId, p!.tz);
    const existing = r.externalId ? await findByExternalId(tx, propertyId, r.externalId) : null;
    if (existing && existing.isTest !== o.isTest) throw new HttpError(409, "That SHR reservation id belongs to a real reservation; test messages can't change it");

    if (r.operation === "cancel") {
      if (!existing) throw new HttpError(404, `Reservation ${r.externalId} isn't in OnePMS`);
      if (existing.status === "cancelled") return { outcome: "already_cancelled", reservationId: existing.id, confirmationNumber: existing.confirmationNumber, steps: ["Already cancelled; nothing changed"], warnings: [] };
      const before = await snapshot(tx, existing.id);
      await cancelReservation(tx, auth, existing.id, `SHR cancellation${r.cancellationNumber ? ` ${r.cancellationNumber}` : ""}`, req);
      return { outcome: "cancelled", reservationId: existing.id, confirmationNumber: existing.confirmationNumber, before, after: await snapshot(tx, existing.id), steps: ["Cancelled; room nights released"], warnings: [] };
    }

    const m = mapped!;
    if (!existing && r.operation === "modify") throw new HttpError(404, `Reservation ${r.externalId} isn't in OnePMS, so it can't be modified`);
    if (!existing) {
      const input = parseCreateInput({
        guest: guestFields(r), arrivalDate: r.arrival, departureDate: r.departure, roomTypeId: m.roomTypeId, ratePlanId: m.ratePlanId,
        adults: r.adults, children: r.children, channel: m.channel, sourceCode: m.sourceCode, marketCode: m.marketCode, guaranteeType: m.guaranteeType,
        specialRequests: cut(r.specialRequests, 2000), comments: cut([r.comments, r.card?.last4 ? `Guarantee card ${r.card.brand ?? ""} ••${r.card.last4}` : null].filter(Boolean).join("\n") || null, 4000),
        // SHR already sold it under its own restrictions; inventory is still checked (no oversell).
        overrideRestrictions: true,
        // A do-not-rent match on a CRS booking is flagged to staff, not rejected.
        dnrAcknowledged: true,
      });
      const created = await createReservation(tx, auth, bd, input, req, {
        nightly: m.nightly,
        values: {
          externalReservationId: r.externalId, crsConfirmation: r.crsConfirmation, otaConfirmation: r.otaConfirmation, channelConfirmation: r.channelConfirmation,
          isTest: o.isTest, integrationEnvironment: o.environment,
        },
      });
      const warnings = [...m.warnings];
      if ("dnrMatches" in created && created.dnrMatches) {
        warnings.push("Guest matches the do-not-rent list");
        await tx.insert(s.notifications).values({ propertyId, audiencePermission: "reservation.modify", severity: "warning", title: `SHR booking ${created.confirmationNumber} matches the do-not-rent list`, body: `${r.guest.firstName} ${r.guest.lastName}, arriving ${r.arrival}. Review before check-in.`, linkPath: `#/reservations/${created.id}` });
      }
      return { outcome: "created", reservationId: created.id, confirmationNumber: created.confirmationNumber, after: await snapshot(tx, created.id), steps: ["Created through the reservation service (inventory locked)"], warnings };
    }

    // ---- Modify (or a re-sent "new" booking that changed)
    if (!["confirmed", "checked_in"].includes(existing.status)) throw new HttpError(409, `Reservation ${existing.confirmationNumber} is ${existing.status.replace("_", " ")}; SHR can't change it`);
    const before = await snapshot(tx, existing.id);
    const steps: string[] = [];
    const [room] = await tx.select().from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, existing.id), eq(s.reservationRooms.state, "active")));
    if (room && room.roomTypeId !== m.roomTypeId) {
      await moveReservation(tx, auth, bd, existing.id, { roomTypeId: m.roomTypeId, keepRate: false, reason: "SHR modification" }, req);
      steps.push(`Room type ${before.roomType} → ${m.roomTypeCode}`);
    }
    if (existing.arrivalDate !== r.arrival || existing.departureDate !== r.departure) {
      await changeReservationDates(tx, auth, bd, existing.id, { arrivalDate: r.arrival!, departureDate: r.departure! }, req);
      steps.push(`Dates ${existing.arrivalDate}–${existing.departureDate} → ${r.arrival}–${r.departure}`);
    }
    const [now] = await tx.select().from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, existing.id), eq(s.reservationRooms.state, "active")));
    if (now && now.ratePlanId !== m.ratePlanId) {
      await changeReservationRate(tx, auth, bd, existing.id, { ratePlanId: m.ratePlanId, rateOverrideCents: null }, req);
      steps.push(`Rate plan ${before.ratePlan} → ${m.ratePlanCode}`);
    }
    const priced = await applySoldNightlyRates(tx, auth, bd, existing.id, m.nightly, req);
    if (priced.changed) steps.push(`${priced.changed} night price(s) updated`);

    const g = guestFields(r);
    const patch: Record<string, unknown> = {};
    const guest: Record<string, unknown> = {};
    const [cur] = await tx.select().from(s.guests).where(eq(s.guests.id, existing.primaryGuestId));
    for (const [k, v] of Object.entries(g)) if (v != null && (cur as any)?.[k] !== v) guest[k] = v;
    if (Object.keys(guest).length) patch.guest = { firstName: cur!.firstName, lastName: cur!.lastName, ...guest };
    if (existing.adults !== r.adults) patch.adults = r.adults;
    if (existing.children !== r.children) patch.children = r.children;
    const sr = cut(r.specialRequests, 2000);
    if (sr !== null && existing.specialRequests !== sr) patch.specialRequests = sr;
    if (m.sourceCode && existing.sourceCode !== m.sourceCode) patch.sourceCode = m.sourceCode;
    if (m.marketCode && existing.marketCode !== m.marketCode) patch.marketCode = m.marketCode;
    if (m.guaranteeType && existing.guaranteeType !== m.guaranteeType) patch.guaranteeType = m.guaranteeType;
    if (Object.keys(patch).length) {
      await updateReservationDetails(tx, auth, existing.id, parsePatchInput(patch), req);
      steps.push(`Updated ${Object.keys(patch).map((k) => (k === "guest" ? `guest ${Object.keys(guest).join("/")}` : k)).join(", ")}`);
    }
    const refs: Partial<typeof s.reservations.$inferInsert> = {};
    if (r.otaConfirmation && r.otaConfirmation !== existing.otaConfirmation) refs.otaConfirmation = r.otaConfirmation;
    if (r.channelConfirmation && r.channelConfirmation !== existing.channelConfirmation) refs.channelConfirmation = r.channelConfirmation;
    if (Object.keys(refs).length) { await tx.update(s.reservations).set(refs).where(eq(s.reservations.id, existing.id)); steps.push("Channel confirmation updated"); }

    if (!steps.length) return { outcome: "unchanged", reservationId: existing.id, confirmationNumber: existing.confirmationNumber, before, after: before, steps: ["Nothing changed"], warnings: m.warnings };
    const after = await snapshot(tx, existing.id);
    await writeAudit(tx, { propertyId, actorUserId: auth.user.id, actorSystem: "SHR", action: "reservation.shr_modified", subjectType: "reservation", subjectId: existing.id, before, after: { ...after, ...origin, steps }, ipAddress: o.ip });
    return { outcome: "modified", reservationId: existing.id, confirmationNumber: existing.confirmationNumber, before, after, steps, warnings: m.warnings };
  });
}

// ---------------------------------------------------------------- Acknowledgement

/** OTA errors (EWT type 3 = business rule, 12 = processing). TODO(SHR-DOCS): verify the error codes SHR expects. */
export const OTA_ERROR = {
  invalid_reservation: { type: "3", code: "321" },
  unknown_room_code: { type: "3", code: "402" },
  unknown_rate_code: { type: "3", code: "249" },
  unknown_source: { type: "3", code: "321" },
  unknown_guarantee: { type: "3", code: "321" },
  hotel_code: { type: "3", code: "392" },
  not_found: { type: "3", code: "245" },
  no_availability: { type: "3", code: "322" },
  processing: { type: "12", code: "448" },
} as const;

export function responseName(bodyName: string) {
  return bodyName === "OTA_CancelRQ" ? "OTA_CancelRS" : bodyName.replace(/RQ$/, "RS");
}

/**
 * The acknowledgement. On success it returns the OnePMS confirmation
 * number next to SHR's id. TODO(SHR-DOCS): verify which ResID_Type SHR
 * expects for the PMS confirmation (10 = hotel is assumed).
 */
export function buildReservationAck(o: {
  rsName: string; echoToken: string | null; ok: boolean; externalId: string | null; confirmationNumber: string | null;
  errors?: { key: keyof typeof OTA_ERROR; text: string }[]; warnings?: string[]; cancelled?: boolean;
}): XmlNode {
  const base: XmlNode = { "@_Version": OTA_VERSION, "@_TimeStamp": otaTimestamp(), ...(o.echoToken ? { "@_EchoToken": o.echoToken } : {}) };
  if (!o.ok) {
    return { [o.rsName]: { ...base, Errors: { Error: (o.errors ?? []).map((e) => ({ "@_Type": OTA_ERROR[e.key].type, "@_Code": OTA_ERROR[e.key].code, "@_ShortText": e.text.slice(0, 255) })) } } };
  }
  const ids = [
    ...(o.externalId ? [{ "@_ResID_Type": "14", "@_ResID_Value": o.externalId, "@_ResID_Source": "SHR" }] : []),
    ...(o.confirmationNumber ? [{ "@_ResID_Type": "10", "@_ResID_Value": o.confirmationNumber, "@_ResID_Source": "OnePMS" }] : []),
  ];
  const content: XmlNode = { ...base, Success: "" };
  if (o.warnings?.length) content.Warnings = { Warning: o.warnings.map((w) => ({ "@_Type": "3", "@_ShortText": w.slice(0, 255) })) };
  if (o.rsName === "OTA_CancelRS") {
    Object.assign(content, { "@_Status": "Cancelled", UniqueID: ids.map((i) => ({ "@_Type": i["@_ResID_Type"], "@_ID": i["@_ResID_Value"] })) });
  } else {
    content.HotelReservations = { HotelReservation: { ...(o.cancelled ? { "@_ResStatus": "Cancelled" } : {}), UniqueID: o.externalId ? { "@_Type": "14", "@_ID": o.externalId } : undefined, ResGlobalInfo: { HotelReservationIDs: { HotelReservationID: ids } } } };
  }
  return { [o.rsName]: content };
}
