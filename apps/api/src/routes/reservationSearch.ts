/**
 * Reservation Search (classic): every filter is optional and they all
 * combine. The dashboard tiles open this with filters filled in.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { can, requireAuth } from "../auth.js";
import { businessDate } from "./auth.js";

const D = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const T = z.string().trim().max(100).optional();
const STATUSES = ["confirmed", "checked_in", "checked_out", "cancelled", "no_show"] as const;

export const Query = z.object({
  conf: T, confIn: z.enum(["any", "onepms", "previous", "shr"]).default("any"),
  lastName: T, firstName: T, guests: z.enum(["all", "primary"]).default("all"),
  vip: T, arrivalFrom: D, arrivalTo: D, departureFrom: D, departureTo: D, payDueBy: D,
  holdType: T, paymentType: T, room: T, roomTypeId: z.uuid().optional(),
  /** "" any · live = confirmed + in house · not_cancelled · or one status */
  status: z.enum(["", "live", "not_cancelled", ...STATUSES]).default(""),
  folio: T, source: T, company: T, groupCode: T, ratePlanId: z.uuid().optional(), plate: T,
  taxExempt: z.enum(["", "yes", "no"]).default(""),
  sort: z.enum(["lastName", "firstName", "arrival", "departure", "room", "status", "balance", "confirmation"]).default("lastName"),
  dir: z.enum(["asc", "desc"]).default("asc"),
  limit: z.coerce.number().int().min(1).max(1000).default(150),
});

export const reservationSearchRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  /** Choices for the search form's drop-downs. */
  app.get("/reservation-search/options", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const lookups = await db.select({ list: s.lookupValues.list, code: s.lookupValues.code, label: s.lookupValues.label }).from(s.lookupValues)
      .where(and(eq(s.lookupValues.propertyId, auth.propertyId), inArray(s.lookupValues.list, ["vip", "hold_type", "payment_type", "source"])))
      .orderBy(asc(s.lookupValues.sortOrder));
    const by = (l: string) => lookups.filter((x) => x.list === l).map(({ code, label }) => ({ code, label }));
    return {
      vip: by("vip"), holdType: by("hold_type"), paymentType: by("payment_type"), source: by("source"),
      roomTypes: await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name }).from(s.roomTypes).where(eq(s.roomTypes.propertyId, auth.propertyId)).orderBy(asc(s.roomTypes.code)),
      ratePlans: await db.select({ id: s.ratePlans.id, code: s.ratePlans.code, name: s.ratePlans.name }).from(s.ratePlans).where(eq(s.ratePlans.propertyId, auth.propertyId)).orderBy(asc(s.ratePlans.sortOrder)),
      groups: await db.select({ code: s.groupBlocks.code, name: s.groupBlocks.name }).from(s.groupBlocks).where(eq(s.groupBlocks.propertyId, auth.propertyId)),
    };
  });

  app.get("/reservation-search", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = Query.parse(req.query);
    const [prop] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const bd = await businessDate(ctx, auth.propertyId, prop!.tz);
    const [rule] = await db.select({ n: s.taxRules.exemptAfterNights }).from(s.taxRules).where(and(
      eq(s.taxRules.propertyId, auth.propertyId), eq(s.taxRules.appliesTo, "room"), sql`${s.taxRules.exemptAfterNights} is not null`,
      lte(s.taxRules.effectiveFrom, bd), sql`(${s.taxRules.effectiveTo} is null or ${s.taxRules.effectiveTo} >= ${bd})`,
    )).limit(1);
    const exemptAfter = rule?.n ?? null;

    const r = s.reservations, g = s.guests;
    const like = (v: string) => `%${v.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    // Tonight's night number (for stays not yet started: the first night; ended: the last).
    const tonight = sql`least(greatest(${bd}::date, ${r.arrivalDate}), ${r.departureDate} - 1)`;
    const exemptSql = exemptAfter ? sql<boolean>`(${r.taxExempt} or (${tonight} - ${r.arrivalDate}) >= ${exemptAfter})` : sql<boolean>`${r.taxExempt}`;
    const balanceSql = sql<number>`(select coalesce(sum(fe.amount_cents), 0) from folio_entries fe join folios f on f.id = fe.folio_id where f.reservation_id = ${r.id})::int`;
    const folioSql = sql<string | null>`(select f.folio_number from folios f where f.reservation_id = ${r.id} order by f.created_at limit 1)`;
    const jonasFolioSql = sql<string | null>`(select e.details->>'jonasFolio' from reservation_events e where e.reservation_id = ${r.id} and e.event_type = 'imported' limit 1)`;

    // Retired SHR mock test reservations never appear.
    const w: (SQL | undefined)[] = [eq(r.propertyId, auth.propertyId), sql`${r.integrationEnvironment} is distinct from 'mock_removed'`];
    if (q.conf) {
      const c = like(q.conf);
      const by = { onepms: [ilike(r.confirmationNumber, c)], previous: [ilike(r.legacyConfirmation, c)], shr: [ilike(r.crsConfirmation, c)] };
      w.push(or(...(q.confIn === "any" ? [...by.onepms, ...by.previous, ...by.shr] : by[q.confIn])));
    }
    const nameCond = (col: "lastName" | "firstName", v: string) => q.guests === "primary"
      ? ilike(g[col], like(v))
      : sql`exists (select 1 from reservation_occupants o join guests og on og.id = o.guest_id where o.reservation_id = ${r.id} and og.${sql.raw(col === "lastName" ? "last_name" : "first_name")} ilike ${like(v)})`;
    if (q.lastName) w.push(nameCond("lastName", q.lastName));
    if (q.firstName) w.push(nameCond("firstName", q.firstName));
    if (q.vip) w.push(eq(g.vipCode, q.vip));
    if (q.arrivalFrom) w.push(gte(r.arrivalDate, q.arrivalFrom));
    if (q.arrivalTo) w.push(lte(r.arrivalDate, q.arrivalTo));
    if (q.departureFrom) w.push(gte(r.departureDate, q.departureFrom));
    if (q.departureTo) w.push(lte(r.departureDate, q.departureTo));
    if (q.payDueBy) w.push(lte(r.nextPaymentDue, q.payDueBy));
    if (q.holdType) w.push(eq(r.guaranteeType, q.holdType));
    if (q.paymentType) w.push(eq(r.paymentType, q.paymentType));
    if (q.room) w.push(eq(s.rooms.number, q.room.replace(/^0+/, "")));
    if (q.roomTypeId) w.push(eq(s.reservationRooms.roomTypeId, q.roomTypeId));
    if (q.status === "live") w.push(inArray(r.status, ["confirmed", "checked_in"]));
    else if (q.status === "not_cancelled") w.push(inArray(r.status, ["confirmed", "checked_in", "checked_out"]));
    else if (q.status) w.push(eq(r.status, q.status));
    if (q.folio) w.push(or(ilike(folioSql, like(q.folio)), sql`${jonasFolioSql} = ${q.folio.replace(/^0+/, "")}`));
    if (q.source) w.push(eq(r.sourceCode, q.source));
    if (q.company) w.push(ilike(r.corporateName, like(q.company)));
    if (q.groupCode) w.push(ilike(s.groupBlocks.code, like(q.groupCode)));
    if (q.ratePlanId) w.push(eq(s.reservationRooms.ratePlanId, q.ratePlanId));
    if (q.plate) w.push(ilike(r.licensePlate, like(q.plate.replace(/\s+/g, ""))));
    if (q.taxExempt === "yes") w.push(exemptSql);
    if (q.taxExempt === "no") w.push(sql`not ${exemptSql}`);

    const sortCol = {
      lastName: g.lastName, firstName: g.firstName, arrival: r.arrivalDate, departure: r.departureDate,
      room: sql`length(${s.rooms.number}), ${s.rooms.number}`, status: r.status, balance: balanceSql, confirmation: r.confirmationNumber,
    }[q.sort];
    const order = q.dir === "desc" ? sql`${sortCol} desc nulls last` : sql`${sortCol} asc nulls last`;

    const rows = await db.select({
      id: r.id, confirmationNumber: r.confirmationNumber, legacyConfirmation: r.legacyConfirmation, crsConfirmation: r.crsConfirmation, isTest: r.isTest,
      status: r.status, guestId: g.id, lastName: g.lastName, firstName: g.firstName, vip: g.vipCode, isDoNotRent: g.isDoNotRent,
      arrivalDate: r.arrivalDate, departureDate: r.departureDate, payDue: r.nextPaymentDue, holdType: r.guaranteeType, paymentType: r.paymentType,
      roomNumber: s.rooms.number, roomTypeCode: s.roomTypes.code, ratePlanCode: s.ratePlans.code,
      rateCents: sql<number | null>`(select n.amount_cents from reservation_nightly_rates n where n.reservation_room_id = ${s.reservationRooms.id} and n.stay_date = ${tonight})`,
      folioNumber: folioSql, previousFolio: jonasFolioSql, balanceCents: balanceSql,
      source: r.sourceCode, company: r.corporateName, groupCode: s.groupBlocks.code, licensePlate: r.licensePlate, taxExempt: exemptSql, taxExemptManual: r.taxExempt,
      adults: r.adults, children: r.children,
      sharers: sql<string | null>`(select string_agg(og.first_name || ' ' || og.last_name, ', ') from reservation_occupants o join guests og on og.id = o.guest_id where o.reservation_id = ${r.id} and o.role <> 'primary')`,
    }).from(r)
      .innerJoin(g, eq(g.id, r.primaryGuestId))
      .leftJoin(s.reservationRooms, and(eq(s.reservationRooms.reservationId, r.id), eq(s.reservationRooms.state, "active")))
      .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
      .leftJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId))
      .leftJoin(s.ratePlans, eq(s.ratePlans.id, s.reservationRooms.ratePlanId))
      .leftJoin(s.groupBlocks, eq(s.groupBlocks.id, r.groupBlockId))
      .where(and(...w))
      .orderBy(order, asc(g.lastName), asc(r.arrivalDate))
      .limit(q.limit + 1);
    return { businessDate: bd, rows: rows.slice(0, q.limit), more: rows.length > q.limit };
  });
};
