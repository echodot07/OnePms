/**
 * Previous-PMS import, in 3 steps:
 *  1. upload a CSV → the original file is kept unchanged, every row is staged
 *  2. check → columns and previous-PMS codes matched, every row validated, nothing
 *     created yet
 *  3. import → valid rows become OnePMS guests / reservations, one row at a
 *     time; re-running never creates duplicates
 */
import type { FastifyPluginAsync } from "fastify";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, asc, desc, eq, isNotNull, lte, or, gte, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { newConfirmation } from "./reservations.js";
import { CODED, FIELDS, checkRow, parseCsv, readableReportColumns, suggestMapping, suggestValue, type Entity } from "../domain/importer.js";
import { maxDate, nightsBetween } from "../domain/dates.js";
import { adjustInventory, nightlyRates, pickRatePlan, ratePlansWithPrices } from "../domain/stay.js";
import { getOrCreateFolio, post } from "../domain/folio.js";

const Id = z.object({ id: z.uuid() });
const MAX_ROWS = 50_000;
/** previous-PMS value → OnePMS code, per coded column ("" = no match / pick by length of stay). */
type ValueMap = Record<string, Record<string, string>>;
type Plans = Awaited<ReturnType<typeof ratePlansWithPrices>>;
type RoomType = typeof s.roomTypes.$inferSelect;
type Options = { dateOrder: "MDY" | "DMY" | "YMD"; fixNameCase?: boolean; valueMap?: ValueMap };

/** Seeded source codes that say which channel a booking came through. */
const CHANNEL_BY_SOURCE: Record<string, "walk_in" | "phone" | "expedia" | "booking_com" | "shr_brand"> = {
  WALKIN: "walk_in", PHONE: "phone", EXPEDIA: "expedia", BOOKING: "booking_com", SHR: "shr_brand",
};
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

export const importRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const bdOf = async (auth: AuthContext) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return businessDate(ctx, auth.propertyId, p!.tz);
  };
  const loadBatch = async (auth: AuthContext, id: string) => {
    const [b] = await db.select().from(s.importBatches).where(and(eq(s.importBatches.id, id), eq(s.importBatches.propertyId, auth.propertyId)));
    if (!b) throw new HttpError(404, "Import not found");
    return b;
  };
  const counts = async (batchId: string) => {
    const rows = await db.select({ status: s.importStagingRows.status, n: sql<number>`count(*)::int` }).from(s.importStagingRows)
      .where(eq(s.importStagingRows.importBatchId, batchId)).groupBy(s.importStagingRows.status);
    return Object.fromEntries(rows.map((r) => [r.status, r.n])) as Record<string, number>;
  };

  /** OnePMS options for each coded column: rate codes and the owner's lists. */
  const choicesFor = async (propertyId: string) => {
    const plans = await db.select({ code: s.ratePlans.code, name: s.ratePlans.name }).from(s.ratePlans)
      .where(and(eq(s.ratePlans.propertyId, propertyId), eq(s.ratePlans.isActive, true))).orderBy(asc(s.ratePlans.sortOrder));
    const lookups = await db.select().from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, propertyId), eq(s.lookupValues.isActive, true)))
      .orderBy(asc(s.lookupValues.sortOrder));
    const out: Record<string, { code: string; name: string }[]> = { rate_plan: plans };
    for (const l of lookups) (out[l.list] ??= []).push({ code: l.code, name: l.label });
    return out;
  };

  /** Every distinct previous-PMS value in the coded columns, with the OnePMS code it maps to. */
  const codeTable = async (propertyId: string, batchId: string, mapping: Record<string, string>, chosen: ValueMap) => {
    const coded = Object.entries(CODED).filter(([k]) => mapping[k]);
    if (!coded.length) return [];
    const choices = await choicesFor(propertyId);
    const rows = await db.select({ raw: s.importStagingRows.raw }).from(s.importStagingRows).where(eq(s.importStagingRows.importBatchId, batchId));
    return coded.map(([field, list]) => {
      const n = new Map<string, number>();
      for (const r of rows) { const v = ((r.raw as Record<string, string>)[mapping[field]!] ?? "").trim(); if (v) n.set(v, (n.get(v) ?? 0) + 1); }
      const opts = choices[list] ?? [];
      return {
        field, label: FIELDS.reservations.find((f) => f.key === field)!.label, column: mapping[field]!, choices: opts,
        values: [...n].sort((a, b) => b[1] - a[1]).map(([raw, count]) => {
          const pick = chosen[field]?.[raw];
          return { raw, count, choice: pick != null && (pick === "" || opts.some((o) => o.code === pick)) ? pick : suggestValue(raw, opts) };
        }),
      };
    });
  };
  const toValueMap = (table: Awaited<ReturnType<typeof codeTable>>): ValueMap =>
    Object.fromEntries(table.map((t) => [t.field, Object.fromEntries(t.values.map((v) => [v.raw, v.choice]))]));

  const checkOptions = async (auth: AuthContext, o: Options) => {
    const bd = await bdOf(auth);
    const types = await db.select().from(s.roomTypes).where(eq(s.roomTypes.propertyId, auth.propertyId));
    const rooms = await db.select().from(s.rooms).where(eq(s.rooms.propertyId, auth.propertyId));
    const [rule] = await db.select({ n: s.taxRules.exemptAfterNights }).from(s.taxRules).where(and(
      eq(s.taxRules.propertyId, auth.propertyId), eq(s.taxRules.appliesTo, "room"), isNotNull(s.taxRules.exemptAfterNights),
      lte(s.taxRules.effectiveFrom, bd), or(isNull(s.taxRules.effectiveTo), gte(s.taxRules.effectiveTo, bd)),
    )).limit(1);
    return {
      bd, types, rooms,
      check: {
        dateOrder: o.dateOrder ?? "MDY", roomTypeCodes: new Set(types.map((t) => t.code)), roomNumbers: new Set(rooms.map((r) => r.number)),
        businessDate: bd, fixNameCase: !!o.fixNameCase, exemptAfterNights: rule?.n ?? null,
      },
    };
  };

  app.get("/imports/fields", { preHandler: can("data.import") }, async () => FIELDS);

  app.get("/imports", { preHandler: can("data.import") }, async (req) => {
    const auth = requireAuth(req);
    return db.select({ b: s.importBatches, by: s.users.displayName }).from(s.importBatches).leftJoin(s.users, eq(s.users.id, s.importBatches.importedBy))
      .where(eq(s.importBatches.propertyId, auth.propertyId)).orderBy(desc(s.importBatches.createdAt)).limit(50)
      .then((r) => r.map((x) => ({ ...x.b, by: x.by })));
  });

  // ---------------------------------------------------------------- 1. Upload
  app.post("/imports", { preHandler: can("data.import"), bodyLimit: 25 * 1024 * 1024 }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ entity: z.enum(["guests", "reservations"]), fileName: z.string().trim().min(1).max(200), content: z.string().min(1) }).parse(req.body);
    const csv = parseCsv(b.content);
    const { headers, rows } = readableReportColumns(csv.headers, csv.rows);
    if (!headers.length || !rows.length) throw new HttpError(400, "That file has no rows. Export it from your previous PMS as CSV with a header row.");
    if (rows.length > MAX_ROWS) throw new HttpError(400, `Up to ${MAX_ROWS} rows per file. Split the export.`);
    const sha = createHash("sha256").update(b.content).digest("hex");

    // Keep the untouched original next to the database (never in git).
    let originalFile: string | null = null;
    if (ctx.dataDir) {
      const dir = join(ctx.dataDir, "imports");
      mkdirSync(dir, { recursive: true });
      originalFile = join(dir, `${sha.slice(0, 16)}-${b.fileName.replace(/[^A-Za-z0-9._-]/g, "_")}`);
      writeFileSync(originalFile, b.content, { flag: "w" });
    }

    return db.transaction(async (tx) => {
      const [batch] = await tx.insert(s.importBatches).values({
        propertyId: auth.propertyId, entity: b.entity, fileName: b.fileName, fileSha256: sha, rowCount: rows.length, headers,
        mapping: suggestMapping(b.entity, headers, rows.slice(0, 50)), originalFile, importedBy: auth.user.id, status: "staged",
        options: { dateOrder: "MDY", fixNameCase: true }, sourceTotals: { rows: rows.length },
      }).returning();
      for (let i = 0; i < rows.length; i += 500) {
        await tx.insert(s.importStagingRows).values(rows.slice(i, i + 500).map((raw, j) => ({ importBatchId: batch!.id, rowNumber: i + j + 2, raw, status: "staged" })));
      }
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "import.uploaded", subjectType: "import_batch", subjectId: batch!.id, after: { fileName: b.fileName, entity: b.entity, rows: rows.length, sha256: sha }, ipAddress: req.ip });
      return { id: batch!.id, headers, mapping: batch!.mapping, rows: rows.length, sample: rows.slice(0, 5) };
    });
  });

  app.get("/imports/:id", { preHandler: can("data.import") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const q = z.object({ status: z.string().optional() }).parse(req.query);
    const batch = await loadBatch(auth, id);
    const rows = await db.select().from(s.importStagingRows)
      .where(and(eq(s.importStagingRows.importBatchId, id), q.status ? eq(s.importStagingRows.status, q.status) : sql`true`))
      .orderBy(asc(s.importStagingRows.rowNumber)).limit(200);
    const codes = batch.entity === "reservations"
      ? await codeTable(auth.propertyId, id, batch.mapping as Record<string, string>, ((batch.options as Options | null)?.valueMap) ?? {})
      : [];
    return { batch, counts: await counts(id), rows, fields: FIELDS[batch.entity as Entity], codes };
  });

  // ---------------------------------------------------------------- 2. Check
  app.post("/imports/:id/check", { preHandler: can("data.import") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      mapping: z.record(z.string(), z.string()), dateOrder: z.enum(["MDY", "DMY", "YMD"]).default("MDY"),
      fixNameCase: z.boolean().default(true), valueMap: z.record(z.string(), z.record(z.string(), z.string())).default({}),
    }).parse(req.body);
    const batch = await loadBatch(auth, id);
    if (batch.status === "imported") throw new HttpError(409, "Already imported");
    const entity = batch.entity as Entity;
    const headers = batch.headers as string[];
    for (const [k, h] of Object.entries(b.mapping)) {
      if (h && !headers.includes(h)) throw new HttpError(400, `Column "${h}" isn't in the file`);
      if (!FIELDS[entity].some((f) => f.key === k)) throw new HttpError(400, `Unknown field ${k}`);
    }
    const mapping = Object.fromEntries(Object.entries(b.mapping).filter(([, h]) => h));
    const hasName = (mapping.firstName && mapping.lastName) || mapping.fullName;
    const missing = FIELDS[entity].filter((f) => f.required && !mapping[f.key] && !((f.key === "firstName" || f.key === "lastName") && hasName));
    if (missing.length) throw new HttpError(400, `Match these first: ${missing.map((f) => f.label).join(", ")}`);

    const valueMap = entity === "reservations" ? toValueMap(await codeTable(auth.propertyId, id, mapping, b.valueMap)) : {};
    const options: Options = { dateOrder: b.dateOrder, fixNameCase: b.fixNameCase, valueMap };
    const { check: opts, types } = await checkOptions(auth, options);
    const plans = entity === "reservations" ? await ratePlansWithPrices(db, auth.propertyId) : [];
    const existingConf = entity === "reservations"
      ? new Set((await db.select({ c: s.reservations.legacyConfirmation }).from(s.reservations).where(and(eq(s.reservations.propertyId, auth.propertyId), sql`${s.reservations.legacyConfirmation} is not null`))).map((r) => r.c))
      : new Set<string | null>();
    const existingGuestRef = entity === "guests"
      ? new Set((await db.select({ r: s.guests.externalRef }).from(s.guests).where(and(eq(s.guests.propertyId, auth.propertyId), eq(s.guests.source, "jonas_import")))).map((r) => r.r))
      : new Set<string | null>();

    const rows = await db.select().from(s.importStagingRows).where(eq(s.importStagingRows.importBatchId, id)).orderBy(asc(s.importStagingRows.rowNumber));
    const seenConf = new Map<string, { room: string | null; arrival: string | null; departure: string | null }>();
    let balance = 0, inHouse = 0;
    await db.transaction(async (tx) => {
      for (const r of rows) {
        if (r.status === "imported") continue;
        const res = checkRow(entity, r.raw as Record<string, string>, mapping, opts);
        const v: any = res.value;
        let skip = res.skip;
        let target: string = entity;
        const notes = [...res.notes];
        if (entity === "reservations" && v.confirmation) {
          const first = seenConf.get(v.confirmation);
          if (existingConf.has(v.confirmation)) skip = "already imported";
          else if (first && first.room === v.room && first.arrival === v.arrival && first.departure === v.departure) {
            // Same confirmation, same room and dates: a second guest sharing the room.
            target = "reservation_occupants";
            notes.length = 0; // tax/price notes belong to the main guest's row
            notes.push(`Extra guest on ${v.confirmation}, room ${v.room ?? "—"}`);
          } else if (first) res.errors.push(`confirmation ${v.confirmation} appears twice in the file with different rooms or dates`);
          if (!first) seenConf.set(v.confirmation, { room: v.room, arrival: v.arrival, departure: v.departure });
        }
        if (entity === "reservations" && target === "reservations" && !skip && !res.errors.length) {
          const type = types.find((t) => t.code === v.roomType)!;
          const pick = choosePlan(plans, v, type, nightsBetween(v.arrival, v.departure).length, valueMap);
          if (pick.problem) res.errors.push(pick.problem);
          else if (v.rateCents == null) notes.push(`Price: ${pick.plan!.code} ${money(pick.plan!.prices[type.id]!)}/night`);
        }
        if (entity === "guests" && v.guest.externalRef && existingGuestRef.has(v.guest.externalRef)) skip = "already imported";
        const status = res.errors.length ? "error" : skip ? "skipped" : "mapped";
        if (status === "mapped" && target === "reservations") { if (v.balanceCents) balance += v.balanceCents; if (v.status === "checked_in") inHouse++; }
        await tx.update(s.importStagingRows).set({
          status, errors: res.errors.length ? [...res.errors, ...notes] : skip ? [`Skipped: ${skip}`] : notes.length ? notes : null,
          sourceKey: v.confirmation ?? v.guest?.externalRef ?? null, targetTable: target,
        }).where(eq(s.importStagingRows.id, r.id));
      }
      const warnings: string[] = [];
      if (entity === "reservations" && inHouse && !mapping.balance) warnings.push(`No balance column: ${inHouse} in-house guests will start at $0.00 in OnePMS. Add "Balance" to the report and upload again, or post opening balances by hand.`);
      if (entity === "reservations" && !mapping.rate) warnings.push("No nightly price column: nights from today on are priced from OnePMS rate codes (see \"Price\" on each row). Compare them with your previous PMS before importing.");
      await tx.update(s.importBatches).set({ mapping, options, status: "validated", sourceTotals: { rows: rows.length, balanceCentsToImport: balance, warnings } }).where(eq(s.importBatches.id, id));
    });
    return { counts: await counts(id), balanceCentsToImport: balance };
  });

  // ---------------------------------------------------------------- 3. Import
  app.post("/imports/:id/commit", { preHandler: can("data.import") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const batch = await loadBatch(auth, id);
    if (batch.status !== "validated") throw new HttpError(409, batch.status === "imported" ? "Already imported" : "Run Check first");
    const entity = batch.entity as Entity;
    const mapping = batch.mapping as Record<string, string>;
    const options = batch.options as Options;
    const { bd, types, rooms, check } = await checkOptions(auth, options);

    const rows = await db.select().from(s.importStagingRows).where(and(eq(s.importStagingRows.importBatchId, id), eq(s.importStagingRows.status, "mapped")))
      .orderBy(asc(s.importStagingRows.rowNumber));
    let imported = 0, failed = 0, balance = 0;
    for (const r of rows) {
      const v: any = checkRow(entity, r.raw as Record<string, string>, mapping, check).value;
      const sharer = r.targetTable === "reservation_occupants";
      try {
        // One row per transaction: a bad row doesn't undo the good ones.
        const targetId = await db.transaction(async (tx) => {
          const tid = entity === "guests" ? await importGuest(tx, auth, v.guest)
            : sharer ? await importSharer(tx, auth, v, id, r.rowNumber, types)
            : await importReservation(tx, auth, v, bd, id, r.rowNumber, types, rooms, options.valueMap ?? {});
          await tx.update(s.importStagingRows).set({ status: "imported", targetId: tid }).where(eq(s.importStagingRows.id, r.id));
          return tid;
        });
        if (targetId) { imported++; if (v.balanceCents && !sharer) balance += v.balanceCents; }
      } catch (e: any) {
        failed++;
        const code = e?.cause?.code ?? e?.code;
        const msg = code === "23P01" ? `room ${v.room} is already booked for those nights` : code === "23505" ? "already exists (same previous-PMS or SHR confirmation)" : e?.message ?? String(e);
        await db.update(s.importStagingRows).set({ status: "error", errors: [msg] }).where(eq(s.importStagingRows.id, r.id));
      }
    }
    const importedTotals = { imported, failed, balanceCents: balance };
    await db.update(s.importBatches).set({ status: "imported", importedTotals, importedAt: new Date() }).where(eq(s.importBatches.id, id));
    await writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "import.committed", subjectType: "import_batch", subjectId: id, after: { entity, ...importedTotals, expectedBalanceCents: (batch.sourceTotals as any)?.balanceCentsToImport ?? 0 }, ipAddress: req.ip });
    return { ...importedTotals, expectedBalanceCents: (batch.sourceTotals as any)?.balanceCentsToImport ?? 0, counts: await counts(id) };
  });
};

/**
 * The OnePMS rate code for an imported stay: the one the owner matched the
 * previous-PMS code to, else the length-of-stay rule. Without a price column the
 * chosen code must have a price, so guests are never charged a fallback rate.
 */
function choosePlan(plans: Plans, v: any, type: RoomType, nights: number, valueMap: ValueMap) {
  const matched = v.rateCode ? valueMap.rateCode?.[v.rateCode] : "";
  if (matched) {
    const plan = plans.find((p) => p.code === matched);
    if (!plan) return { plan: null, locked: false, problem: `rate code ${matched} no longer exists` };
    if (v.rateCents == null && plan.prices[type.id] == null) return { plan, locked: true, problem: `${plan.code} has no price for ${type.code} yet. Set it in Settings → Rates.` };
    return { plan, locked: true, problem: null };
  }
  const pick = pickRatePlan(plans, nights, type.id);
  if (!pick.plan) return { plan: null, locked: false, problem: "no rate code available" };
  if (v.rateCents == null && (pick.warning || pick.plan.prices[type.id] == null)) {
    const tier = plans.find((p) => p.isActive && p.autoSelect && nights >= p.minNights && (p.maxNights == null || nights <= p.maxNights)) ?? pick.plan;
    return {
      plan: null, locked: false,
      problem: `${tier.code} has no price for ${type.code} yet (${nights}-night stay). Set it in Settings → Rates${v.rateCode ? `, or match code ${v.rateCode} to a priced rate code` : ""}.`,
    };
  }
  return { plan: pick.plan, locked: v.rateCents != null, problem: null };
}

async function importGuest(tx: Db, auth: AuthContext, guest: any) {
  const [g] = await tx.insert(s.guests).values({ propertyId: auth.propertyId, ...guest, source: "jonas_import" }).returning();
  return g!.id;
}

/** Finds the guest by email (or phone + last name), else creates them. */
async function findOrCreateGuest(tx: Db, auth: AuthContext, g: any) {
  const [byEmail] = g.email ? await tx.select().from(s.guests).where(and(eq(s.guests.propertyId, auth.propertyId), eq(s.guests.email, g.email))) : [];
  if (byEmail) return byEmail.id;
  const [byPhone] = g.phone ? await tx.select().from(s.guests).where(and(eq(s.guests.propertyId, auth.propertyId), eq(s.guests.phone, g.phone), sql`lower(${s.guests.lastName}) = lower(${g.lastName})`)) : [];
  if (byPhone) return byPhone.id;
  return importGuest(tx, auth, g);
}

async function importReservation(tx: Db, auth: AuthContext, v: any, bd: string, batchId: string, rowNumber: number,
  types: RoomType[], rooms: (typeof s.rooms.$inferSelect)[], valueMap: ValueMap) {
  const type = types.find((t) => t.code === v.roomType)!;
  const room = v.room ? rooms.find((r) => r.number === v.room) : null;
  if (room && room.roomTypeId !== type.id) throw new Error(`room ${room.number} is ${types.find((t) => t.id === room.roomTypeId)?.code} in OnePMS, not ${type.code}`);
  if (v.adults + v.children > type.maxOccupancy) throw new Error(`${type.code} holds at most ${type.maxOccupancy} guests`);
  const inHouse = v.status === "checked_in";
  if (inHouse && room?.serviceStatus !== "in_service") throw new Error(`room ${room?.number} is out of order in OnePMS`);

  const guestId = await findOrCreateGuest(tx, auth, v.guest);
  const nights = nightsBetween(v.arrival, v.departure);
  const pick = choosePlan(await ratePlansWithPrices(tx, auth.propertyId), v, type, nights.length, valueMap);
  if (pick.problem) throw new Error(pick.problem);
  const plan = pick.plan!;
  // Nights the previous PMS already charged (in-house guests) aren't priced again here.
  const future = inHouse ? nights.filter((d) => d >= bd) : nights;
  const priced = v.rateCents != null ? future.map((date) => ({ date, rateCents: v.rateCents })) : await nightlyRates(tx, auth.propertyId, type.id, future, plan.id);

  // previous-PMS codes the owner matched; anything unmatched is kept as a comment.
  const code = (field: string) => (v[field] ? valueMap[field]?.[v[field]] || null : null);
  const sourceCode = code("source"), paymentType = code("paymentType"), guaranteeType = code("holdType");
  const unmatched = [
    v.source && !sourceCode ? `Previous PMS source: ${v.source}` : null,
    v.paymentType && !paymentType ? `Previous PMS pay by: ${v.paymentType}` : null,
    v.holdType && !guaranteeType ? `Previous PMS hold: ${v.holdType}` : null,
    v.rateCode && !valueMap.rateCode?.[v.rateCode] ? `Previous PMS rate code: ${v.rateCode}` : null,
    v.market ? `Previous PMS market: ${v.market}` : null,
  ];

  await adjustInventory(tx, auth.propertyId, type.id, inHouse ? maxDate(bd, v.arrival) : v.arrival, v.departure, 1);
  const [res] = await tx.insert(s.reservations).values({
    propertyId: auth.propertyId, confirmationNumber: newConfirmation(), legacyConfirmation: v.confirmation, crsConfirmation: v.crsConfirmation,
    status: v.status, primaryGuestId: guestId, arrivalDate: v.arrival, departureDate: v.departure, adults: v.adults, children: v.children,
    channel: (sourceCode && CHANNEL_BY_SOURCE[sourceCode]) || "direct", sourceCode, paymentType, guaranteeType, nextPaymentDue: v.payDue,
    comments: [v.comments, ...unmatched].filter(Boolean).join(" · ") || null,
    licensePlate: v.licensePlate, ratePlanLocked: pick.locked, rateOverrideCents: v.rateCents,
    checkedInAt: inHouse ? new Date() : null, createdBy: auth.user.id,
  }).returning();
  const [rr] = await tx.insert(s.reservationRooms).values({
    reservationId: res!.id, roomTypeId: type.id, ratePlanId: plan.id, roomId: room?.id ?? null, startDate: v.arrival, endDate: v.departure,
  }).returning();
  if (priced.length) await tx.insert(s.reservationNightlyRates).values(priced.map((p) => ({ reservationRoomId: rr!.id, stayDate: p.date, amountCents: p.rateCents })));
  await tx.insert(s.reservationOccupants).values({ reservationId: res!.id, guestId, role: "primary" });
  await tx.insert(s.reservationEvents).values({
    reservationId: res!.id, eventType: "imported", toStatus: v.status,
    details: { from: "Previous PMS", confirmation: v.confirmation, crsConfirmation: v.crsConfirmation, jonasFolio: v.jonasFolio, jonasRateCode: v.rateCode, jonasTaxExempt: v.jonasExempt, batchId, row: rowNumber },
    actorUserId: auth.user.id,
  });

  if (v.balanceCents) {
    const folio = await getOrCreateFolio(tx, auth.propertyId, res!.id);
    await post(tx, {
      propertyId: auth.propertyId, folioId: folio.id, kind: "adjustment", transactionCode: "OPEN-BAL",
      description: `Opening balance from previous PMS (conf ${v.confirmation})`, amountCents: v.balanceCents, businessDate: bd,
      postingKey: `import:${batchId}:${rowNumber}`, postedBy: auth.user.id, postedBySystem: "jonas_import",
    });
  }
  return res!.id;
}

/** A second guest sharing a room: added to the main guest's reservation. */
async function importSharer(tx: Db, auth: AuthContext, v: any, batchId: string, rowNumber: number, types: RoomType[]) {
  const [res] = await tx.select().from(s.reservations).where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservations.legacyConfirmation, v.confirmation)));
  if (!res) throw new Error(`the main guest on ${v.confirmation} wasn't imported, so this sharer can't be added`);
  const guestId = await findOrCreateGuest(tx, auth, v.guest);
  const occ = await tx.select().from(s.reservationOccupants).where(eq(s.reservationOccupants.reservationId, res.id));
  if (occ.some((o) => o.guestId === guestId)) return res.id;
  const [rr] = await tx.select({ roomTypeId: s.reservationRooms.roomTypeId }).from(s.reservationRooms).where(eq(s.reservationRooms.reservationId, res.id)).limit(1);
  const type = types.find((t) => t.id === rr?.roomTypeId);
  const adults = Math.max(res.adults, occ.length + 1);
  if (type && adults + res.children > type.maxOccupancy) throw new Error(`${type.code} holds at most ${type.maxOccupancy} guests`);
  await tx.insert(s.reservationOccupants).values({ reservationId: res.id, guestId, role: "occupant" });
  await tx.update(s.reservations).set({ adults, version: sql`${s.reservations.version} + 1`, updatedAt: new Date() }).where(eq(s.reservations.id, res.id));
  await tx.insert(s.reservationEvents).values({
    reservationId: res.id, eventType: "occupant_added", details: { from: "Previous PMS", confirmation: v.confirmation, guest: `${v.guest.firstName} ${v.guest.lastName}`, batchId, row: rowNumber },
    actorUserId: auth.user.id,
  });
  return res.id;
}
