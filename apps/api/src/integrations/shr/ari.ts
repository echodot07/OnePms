/**
 * OnePMS → SHR availability, rates and inventory (ARI).
 *
 * Built at SEND time from OnePMS's own engines, never from stale data:
 *   inventory     sellableByNight() — rooms − sold − out of order (+ the
 *                 overbooking allowance only when the hotel switched it on)
 *   rates         nightlyRates() — standard price, date prices, linked rates
 *   restrictions  rate_restrictions — stop sell, CTA, CTD, min / max stay
 *
 * TODO(SHR-DOCS): verify message choice (OTA_HotelInvCountNotifRQ for
 * counts, OTA_HotelRateAmountNotifRQ for prices, OTA_HotelAvailNotifRQ for
 * restrictions), InvCount CountType (2 = available assumed), whether
 * StatusApplicationControl End is inclusive (assumed), how to clear a max
 * stay, occupancy-based prices, and the publishing horizon (365 days).
 */
import { and, eq, inArray } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { addDays, nightsBetween } from "../../domain/dates.js";
import { nightlyRates, sellableByNight } from "../../domain/stay.js";
import { OTA_VERSION, otaTimestamp, type XmlNode } from "./xml.js";
import { outboundRates, outboundRoomCodes } from "./mappings.js";
import type { MappingProblem } from "./reservations.js";

export const HORIZON_DAYS = 365;

export type AriBuild =
  | { kind: "send"; bodyName: string; body: XmlNode; summary: string; items: number }
  | { kind: "skip"; reason: string }
  | { kind: "error"; problems: MappingProblem[] };

type Msg = typeof s.crsMessages.$inferSelect;
export type Restriction = { stopSell: boolean; cta: boolean; ctd: boolean; minStay: number | null; maxStay: number | null };

/** Consecutive dates with the same value become one Start–End range (End inclusive). */
export function ranges<T>(days: { date: string; v: T }[], same: (a: T, b: T) => boolean = (a, b) => JSON.stringify(a) === JSON.stringify(b)) {
  const out: { start: string; end: string; v: T }[] = [];
  for (const d of days) {
    const last = out.at(-1);
    if (last && same(last.v, d.v) && addDays(last.end, 1) === d.date) last.end = d.date;
    else out.push({ start: d.date, end: d.date, v: d.v });
  }
  return out;
}

const money = (c: number) => (c / 100).toFixed(2);
const head = (echo: string) => ({ "@_Version": OTA_VERSION, "@_TimeStamp": otaTimestamp(), "@_EchoToken": echo });

/** Dates to publish: never before the business date, never past the horizon. `to` is exclusive. */
function window(bd: string, from: unknown, to: unknown, inclusiveTo = false) {
  const f = typeof from === "string" && from > bd ? from : bd;
  let t = typeof to === "string" ? (inclusiveTo ? addDays(to, 1) : to) : addDays(bd, HORIZON_DAYS);
  if (t > addDays(bd, HORIZON_DAYS)) t = addDays(bd, HORIZON_DAYS);
  return nightsBetween(f, t);
}

async function roomTypeIdsFor(db: Db, propertyId: string, p: Record<string, any>) {
  if (typeof p.roomTypeId === "string") return [p.roomTypeId as string];
  if (Array.isArray(p.roomTypeIds)) return p.roomTypeIds as string[];
  if (typeof p.roomType === "string") {
    const [t] = await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, propertyId), eq(s.roomTypes.code, p.roomType)));
    return t ? [t.id] : [];
  }
  return (await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, propertyId), eq(s.roomTypes.isActive, true)))).map((t) => t.id);
}

/** Builds the OTA message for one outbox row. */
export async function buildAriMessage(db: Db, propertyId: string, hotelCode: string, msg: Msg, bd: string): Promise<AriBuild> {
  const p = (msg.payload ?? {}) as Record<string, any>;
  const rooms = await outboundRoomCodes(db, propertyId);
  const echo = msg.externalMessageId;

  if (msg.messageType === "ari_avail") {
    const typeIds = await roomTypeIdsFor(db, propertyId, p);
    const nights = window(bd, p.from ?? p.start, p.to ?? p.end);
    if (!nights.length) return { kind: "skip", reason: "The dates are in the past; nothing to publish" };
    const unmapped = typeIds.filter((id) => !rooms.has(id));
    if (unmapped.length === typeIds.length) {
      const [t] = await db.select({ code: s.roomTypes.code }).from(s.roomTypes).where(inArray(s.roomTypes.id, typeIds.length ? typeIds : ["00000000-0000-0000-0000-000000000000"]));
      return { kind: "error", problems: [{ reason: "unknown_room_mapping", code: t?.code ?? null, detail: `Room type ${t?.code ?? "?"} has no SHR room code, so its availability can't be published` }] };
    }
    const inventory: XmlNode[] = [];
    for (const id of typeIds.filter((x) => rooms.has(x))) {
      const counts = typeof p.override?.count === "number" ? nights.map((date) => ({ date, count: p.override.count as number })) : await sellableByNight(db, propertyId, id, nights);
      for (const r of ranges(counts.map((c) => ({ date: c.date, v: c.count })))) {
        inventory.push({
          StatusApplicationControl: { "@_Start": r.start, "@_End": r.end, "@_InvTypeCode": rooms.get(id)!.remote },
          InvCounts: { InvCount: { "@_CountType": "2", "@_Count": String(r.v) } },
        });
      }
    }
    return {
      kind: "send", bodyName: "OTA_HotelInvCountNotifRQ", items: inventory.length,
      summary: `Availability ${nights[0]} → ${nights.at(-1)} for ${typeIds.filter((x) => rooms.has(x)).map((x) => rooms.get(x)!.code).join(", ")}`,
      body: { OTA_HotelInvCountNotifRQ: { ...head(echo), Inventories: { "@_HotelCode": hotelCode, Inventory: inventory } } },
    };
  }

  if (msg.messageType === "ari_rate") {
    const [plan] = await db.select().from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, propertyId), typeof p.ratePlanId === "string" ? eq(s.ratePlans.id, p.ratePlanId) : eq(s.ratePlans.code, String(p.ratePlan ?? ""))));
    if (!plan) return { kind: "skip", reason: `Rate plan ${p.ratePlan ?? p.ratePlanId ?? "?"} no longer exists` };
    const maps = (await outboundRates(db, propertyId)).filter((m) => m.ratePlanId === plan.id);
    if (!maps.length) return { kind: "skip", reason: `${plan.code} isn't published to SHR (no rate mapping, or Send ARI is off)` };
    const nights = window(bd, p.from, p.to, true);
    if (!nights.length) return { kind: "skip", reason: "The dates are in the past; nothing to publish" };
    const out: XmlNode[] = [];
    const skipped: string[] = [];
    for (const [typeId, room] of rooms) {
      for (const m of maps.filter((x) => !x.scope || x.scope === room.code)) {
        let prices: { date: string; rateCents: number }[];
        try {
          prices = typeof p.override?.amountCents === "number" ? nights.map((date) => ({ date, rateCents: p.override.amountCents as number })) : await nightlyRates(db, propertyId, typeId, nights, plan.id);
        } catch { skipped.push(room.code); continue; }
        for (const r of ranges(prices.map((x) => ({ date: x.date, v: x.rateCents })))) {
          out.push({
            StatusApplicationControl: { "@_Start": r.start, "@_End": r.end, "@_InvTypeCode": room.remote, "@_RatePlanCode": m.remote },
            Rates: { Rate: { BaseByGuestAmts: { BaseByGuestAmt: { "@_AmountBeforeTax": money(r.v), "@_CurrencyCode": m.currency } } } },
          });
        }
      }
    }
    if (!out.length) return { kind: "skip", reason: `No ${plan.code} prices to publish${skipped.length ? ` (no price set for ${skipped.join(", ")})` : ""}` };
    return {
      kind: "send", bodyName: "OTA_HotelRateAmountNotifRQ", items: out.length,
      summary: `${plan.code} prices ${nights[0]} → ${nights.at(-1)}${skipped.length ? ` (no price for ${skipped.join(", ")})` : ""}`,
      body: { OTA_HotelRateAmountNotifRQ: { ...head(echo), RateAmountMessages: { "@_HotelCode": hotelCode, RateAmountMessage: out } } },
    };
  }

  if (msg.messageType === "ari_restriction") {
    const typeIds = (await roomTypeIdsFor(db, propertyId, p)).filter((id) => rooms.has(id));
    if (!typeIds.length) return { kind: "error", problems: [{ reason: "unknown_room_mapping", code: null, detail: "None of these room types has an SHR room code" }] };
    const nights = window(bd, p.from, p.to, true);
    if (!nights.length) return { kind: "skip", reason: "The dates are in the past; nothing to publish" };
    const maps = (await outboundRates(db, propertyId)).filter((m) => !p.ratePlanId || m.ratePlanId === p.ratePlanId);
    if (!maps.length) return { kind: "skip", reason: "No rate is published to SHR (no rate mapping, or Send ARI is off)" };
    const rows = await db.select().from(s.rateRestrictions).where(and(eq(s.rateRestrictions.propertyId, propertyId), inArray(s.rateRestrictions.roomTypeId, typeIds), inArray(s.rateRestrictions.stayDate, nights)));
    const out: XmlNode[] = [];
    for (const typeId of typeIds) {
      const room = rooms.get(typeId)!;
      for (const m of maps.filter((x) => !x.scope || x.scope === room.code)) {
        const days = nights.map((date) => {
          if (p.override) return { date, v: { stopSell: !!p.override.stopSell, cta: !!p.override.cta, ctd: !!p.override.ctd, minStay: p.override.minStay ?? null, maxStay: p.override.maxStay ?? null } as Restriction };
          const hit = rows.filter((r) => r.roomTypeId === typeId && r.stayDate === date && (r.ratePlanId == null || r.ratePlanId === m.ratePlanId));
          const mins = hit.map((r) => r.minStay).filter((x): x is number => x != null);
          const maxs = hit.map((r) => r.maxStay).filter((x): x is number => x != null);
          return { date, v: { stopSell: hit.some((r) => r.stopSell), cta: hit.some((r) => r.closedToArrival), ctd: hit.some((r) => r.closedToDeparture), minStay: mins.length ? Math.max(...mins) : null, maxStay: maxs.length ? Math.min(...maxs) : null } as Restriction };
        });
        for (const r of ranges(days)) {
          const ctl = { "@_Start": r.start, "@_End": r.end, "@_InvTypeCode": room.remote, "@_RatePlanCode": m.remote };
          const los: XmlNode[] = [{ "@_MinMaxMessageType": "SetMinLOS", "@_Time": String(r.v.minStay ?? 1), "@_TimeUnit": "Day" }];
          if (r.v.maxStay) los.push({ "@_MinMaxMessageType": "SetMaxLOS", "@_Time": String(r.v.maxStay), "@_TimeUnit": "Day" });
          out.push({ StatusApplicationControl: ctl, RestrictionStatus: { "@_Restriction": "Master", "@_Status": r.v.stopSell ? "Close" : "Open" } });
          out.push({ StatusApplicationControl: ctl, RestrictionStatus: { "@_Restriction": "Arrival", "@_Status": r.v.cta ? "Close" : "Open" } });
          out.push({ StatusApplicationControl: ctl, RestrictionStatus: { "@_Restriction": "Departure", "@_Status": r.v.ctd ? "Close" : "Open" } });
          out.push({ StatusApplicationControl: ctl, LengthsOfStay: { LengthOfStay: los } });
        }
      }
    }
    return {
      kind: "send", bodyName: "OTA_HotelAvailNotifRQ", items: out.length,
      summary: `Restrictions ${nights[0]} → ${nights.at(-1)} for ${typeIds.map((x) => rooms.get(x)!.code).join(", ")}`,
      body: { OTA_HotelAvailNotifRQ: { ...head(echo), AvailStatusMessages: { "@_HotelCode": hotelCode, AvailStatusMessage: out } } },
    };
  }

  if (msg.messageType === "res_no_show" || msg.messageType === "res_modify") {
    // TODO(SHR-DOCS): verify SHR accepts PMS-originated status updates (no-show, stay-over) and their format.
    const [r] = await db.select().from(s.reservations).where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.confirmationNumber, String(p.confirmationNumber ?? ""))));
    if (!r?.externalReservationId && !r?.crsConfirmation) return { kind: "skip", reason: "Not an SHR booking; SHR doesn't need to know" };
    if (r.isTest) return { kind: "skip", reason: "Mock test reservation; never sent to SHR" };
    const status = msg.messageType === "res_no_show" ? "No-show" : "Modify";
    return {
      kind: "send", bodyName: "OTA_HotelResNotifRQ", items: 1,
      summary: `${status} for SHR ${r.externalReservationId ?? r.crsConfirmation}`,
      body: {
        OTA_HotelResNotifRQ: {
          ...head(echo), "@_ResStatus": status,
          HotelReservations: {
            HotelReservation: {
              "@_ResStatus": status,
              UniqueID: { "@_Type": "14", "@_ID": r.externalReservationId ?? r.crsConfirmation },
              RoomStays: { RoomStay: { TimeSpan: { "@_Start": r.arrivalDate, "@_End": String(p.departureDate ?? r.departureDate) }, BasicPropertyInfo: { "@_HotelCode": hotelCode } } },
              ResGlobalInfo: { HotelReservationIDs: { HotelReservationID: [{ "@_ResID_Type": "14", "@_ResID_Value": r.externalReservationId ?? r.crsConfirmation }, { "@_ResID_Type": "10", "@_ResID_Value": r.confirmationNumber, "@_ResID_Source": "OnePMS" }] } },
            },
          },
        },
      },
    };
  }

  return { kind: "skip", reason: `Message type ${msg.messageType} isn't sent to SHR` };
}
