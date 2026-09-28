/**
 * OnePMS ↔ SHR code mappings (stored in crs_mappings).
 *
 * Room types and rate plans are mapped by their OnePMS record id (the code
 * is kept alongside for reading), never by display name. Sources, markets
 * and guarantees map to values in Administration → Reservation lists.
 * An unmapped code is never guessed: the message goes to Mapping Errors.
 */
import { and, eq, inArray } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";

export const MAPPING_TYPES = ["room_type", "rate_plan", "source", "market", "guarantee"] as const;
export type MappingType = (typeof MAPPING_TYPES)[number];
/** The Reservation list each lookup mapping points at. */
export const LOOKUP_LIST: Record<"source" | "market" | "guarantee", string> = { source: "source", market: "market", guarantee: "hold_type" };

export type Mapping = typeof s.crsMappings.$inferSelect;

export async function listMappings(db: Db, propertyId: string) {
  return db.select().from(s.crsMappings).where(and(eq(s.crsMappings.propertyId, propertyId), eq(s.crsMappings.crs, "shr")));
}

/** SHR room code → OnePMS room type (active mapping, room type still in use). */
export async function resolveRoomType(db: Db, propertyId: string, remoteCode: string) {
  const [m] = await db.select({ m: s.crsMappings, t: s.roomTypes }).from(s.crsMappings)
    .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.crsMappings.localId))
    .where(and(eq(s.crsMappings.propertyId, propertyId), eq(s.crsMappings.crs, "shr"), eq(s.crsMappings.mappingType, "room_type"),
      eq(s.crsMappings.remoteCode, remoteCode), eq(s.crsMappings.isActive, true)));
  return m && m.t.isActive && m.t.propertyId === propertyId ? { roomTypeId: m.t.id, code: m.t.code } : null;
}

/** SHR rate code → OnePMS rate plan; a mapping limited to this room type wins over an "all room types" one. */
export async function resolveRatePlan(db: Db, propertyId: string, remoteCode: string, roomTypeCode: string | null) {
  const rows = await db.select({ m: s.crsMappings, p: s.ratePlans }).from(s.crsMappings)
    .innerJoin(s.ratePlans, eq(s.ratePlans.id, s.crsMappings.localId))
    .where(and(eq(s.crsMappings.propertyId, propertyId), eq(s.crsMappings.crs, "shr"), eq(s.crsMappings.mappingType, "rate_plan"),
      eq(s.crsMappings.remoteCode, remoteCode), eq(s.crsMappings.isActive, true)));
  const hit = rows.find((r) => r.m.scope && r.m.scope === roomTypeCode) ?? rows.find((r) => !r.m.scope);
  return hit && hit.p.isActive && hit.p.propertyId === propertyId ? { ratePlanId: hit.p.id, code: hit.p.code } : null;
}

/** SHR source / market / guarantee code → the OnePMS list value code. */
export async function resolveLookup(db: Db, propertyId: string, type: "source" | "market" | "guarantee", remoteCode: string) {
  const [m] = await db.select().from(s.crsMappings).where(and(eq(s.crsMappings.propertyId, propertyId), eq(s.crsMappings.crs, "shr"),
    eq(s.crsMappings.mappingType, type), eq(s.crsMappings.remoteCode, remoteCode), eq(s.crsMappings.isActive, true)));
  if (!m) return null;
  const [v] = await db.select().from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, propertyId), eq(s.lookupValues.list, LOOKUP_LIST[type]), eq(s.lookupValues.code, m.localCode)));
  return v ? v.code : null;
}

/** OnePMS room type → SHR room code (outbound ARI). */
export async function outboundRoomCodes(db: Db, propertyId: string) {
  const rows = await db.select({ m: s.crsMappings, t: s.roomTypes }).from(s.crsMappings)
    .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.crsMappings.localId))
    .where(and(eq(s.crsMappings.propertyId, propertyId), eq(s.crsMappings.crs, "shr"), eq(s.crsMappings.mappingType, "room_type"), eq(s.crsMappings.isActive, true)));
  return new Map(rows.filter((r) => r.t.isActive).map((r) => [r.t.id, { remote: r.m.remoteCode, code: r.t.code }]));
}

/** Rate mappings that publish ARI: OnePMS rate plan id → SHR rate codes (per room type scope). */
export async function outboundRates(db: Db, propertyId: string) {
  const rows = await db.select({ m: s.crsMappings, p: s.ratePlans }).from(s.crsMappings)
    .innerJoin(s.ratePlans, eq(s.ratePlans.id, s.crsMappings.localId))
    .where(and(eq(s.crsMappings.propertyId, propertyId), eq(s.crsMappings.crs, "shr"), eq(s.crsMappings.mappingType, "rate_plan"),
      eq(s.crsMappings.isActive, true), eq(s.crsMappings.sendAri, true)));
  return rows.filter((r) => r.p.isActive).map((r) => ({ ratePlanId: r.p.id, code: r.p.code, remote: r.m.remoteCode, scope: r.m.scope, currency: r.m.currency ?? "USD" }));
}

/**
 * Checks every mapping still points at something real, and lists room
 * types / rate plans with no mapping. Used by Validate and by production activation.
 */
export async function validateMappings(db: Db, propertyId: string) {
  const maps = await listMappings(db, propertyId);
  const types = await db.select().from(s.roomTypes).where(eq(s.roomTypes.propertyId, propertyId));
  const plans = await db.select().from(s.ratePlans).where(eq(s.ratePlans.propertyId, propertyId));
  const lists = await db.select().from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, propertyId), inArray(s.lookupValues.list, Object.values(LOOKUP_LIST))));
  const rows = maps.map((m) => {
    let problem: string | null = null;
    if (m.mappingType === "room_type") {
      const t = types.find((x) => x.id === m.localId);
      problem = !t ? "The OnePMS room type no longer exists" : !t.isActive ? `${t.code} is not in use` : null;
    } else if (m.mappingType === "rate_plan") {
      const p = plans.find((x) => x.id === m.localId);
      problem = !p ? "The OnePMS rate plan no longer exists" : !p.isActive ? `${p.code} is not in use` : null;
      if (!problem && m.scope && !types.some((t) => t.code === m.scope && t.isActive)) problem = `Room type ${m.scope} isn't in use`;
    } else if (m.mappingType in LOOKUP_LIST) {
      const list = LOOKUP_LIST[m.mappingType as keyof typeof LOOKUP_LIST];
      problem = lists.some((v) => v.list === list && v.code === m.localCode) ? null : `"${m.localCode}" isn't in the ${list.replace("_", " ")} list`;
    }
    return { id: m.id, mappingType: m.mappingType, localCode: m.localCode, remoteCode: m.remoteCode, isActive: m.isActive, status: !m.isActive ? "disabled" : problem ? "invalid" : "ok", problem };
  });
  const mappedTypes = new Set(maps.filter((m) => m.mappingType === "room_type" && m.isActive).map((m) => m.localId));
  const mappedPlans = new Set(maps.filter((m) => m.mappingType === "rate_plan" && m.isActive).map((m) => m.localId));
  return {
    rows,
    invalid: rows.filter((r) => r.status === "invalid").length,
    unmappedRoomTypes: types.filter((t) => t.isActive && !mappedTypes.has(t.id)).map((t) => t.code),
    unmappedRatePlans: plans.filter((p) => p.isActive && !mappedPlans.has(p.id)).map((p) => p.code),
  };
}
