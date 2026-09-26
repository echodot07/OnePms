/**
 * Jonas Chorum import, in 3 steps:
 *  1. upload a CSV → the original file is kept unchanged, every row is staged
 *  2. check → columns matched, every row validated, nothing created yet
 *  3. import → valid rows become OnePMS guests / reservations, one row at a
 *     time; re-running never creates duplicates
 */
import type { FastifyPluginAsync } from "fastify";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { newConfirmation } from "./reservations.js";
import { FIELDS, checkRow, parseCsv, suggestMapping, type Entity } from "../domain/importer.js";
import { maxDate, nightsBetween } from "../domain/dates.js";
import { adjustInventory, nightlyRates, pickRatePlan, ratePlansWithPrices } from "../domain/stay.js";
import { getOrCreateFolio, post } from "../domain/folio.js";

const Id = z.object({ id: z.uuid() });
const MAX_ROWS = 50_000;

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
    const { headers, rows } = parseCsv(b.content);
    if (!headers.length || !rows.length) throw new HttpError(400, "That file has no rows. Export it from Jonas as CSV with a header row.");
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
        mapping: suggestMapping(b.entity, headers), originalFile, importedBy: auth.user.id, status: "staged",
        sourceTotals: { rows: rows.length },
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
    return { batch, counts: await counts(id), rows, fields: FIELDS[batch.entity as Entity] };
  });

  // ---------------------------------------------------------------- 2. Check
  app.post("/imports/:id/check", { preHandler: can("data.import") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ mapping: z.record(z.string(), z.string()), dateOrder: z.enum(["MDY", "DMY", "YMD"]).default("MDY") }).parse(req.body);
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

    const bd = await bdOf(auth);
    const types = await db.select({ code: s.roomTypes.code }).from(s.roomTypes).where(eq(s.roomTypes.propertyId, auth.propertyId));
    const roomNums = await db.select({ number: s.rooms.number }).from(s.rooms).where(eq(s.rooms.propertyId, auth.propertyId));
    const opts = { dateOrder: b.dateOrder, roomTypeCodes: new Set(types.map((t) => t.code)), roomNumbers: new Set(roomNums.map((r) => r.number)), businessDate: bd };
    const existingConf = entity === "reservations"
      ? new Set((await db.select({ c: s.reservations.legacyConfirmation }).from(s.reservations).where(and(eq(s.reservations.propertyId, auth.propertyId), sql`${s.reservations.legacyConfirmation} is not null`))).map((r) => r.c))
      : new Set<string | null>();
    const existingGuestRef = entity === "guests"
      ? new Set((await db.select({ r: s.guests.externalRef }).from(s.guests).where(and(eq(s.guests.propertyId, auth.propertyId), eq(s.guests.source, "jonas_import")))).map((r) => r.r))
      : new Set<string | null>();

    const rows = await db.select().from(s.importStagingRows).where(eq(s.importStagingRows.importBatchId, id));
    const seenConf = new Set<string>();
    let balance = 0;
    await db.transaction(async (tx) => {
      for (const r of rows) {
        if (r.status === "imported") continue;
        const res = checkRow(entity, r.raw as Record<string, string>, mapping, opts);
        const v: any = res.value;
        let skip = res.skip;
        if (entity === "reservations" && v.confirmation) {
          if (existingConf.has(v.confirmation)) skip = "already imported";
          else if (seenConf.has(v.confirmation)) res.errors.push(`confirmation ${v.confirmation} appears twice in the file`);
          seenConf.add(v.confirmation);
        }
        if (entity === "guests" && v.guest.externalRef && existingGuestRef.has(v.guest.externalRef)) skip = "already imported";
        const status = res.errors.length ? "error" : skip ? "skipped" : "mapped";
        if (status === "mapped" && v.balanceCents) balance += v.balanceCents;
        await tx.update(s.importStagingRows).set({
          status, errors: res.errors.length ? res.errors : skip ? [`Skipped: ${skip}`] : null,
          sourceKey: v.confirmation ?? v.guest?.externalRef ?? null, targetTable: entity,
        }).where(eq(s.importStagingRows.id, r.id));
      }
      await tx.update(s.importBatches).set({ mapping, options: { dateOrder: b.dateOrder }, status: "validated", sourceTotals: { rows: rows.length, balanceCentsToImport: balance } }).where(eq(s.importBatches.id, id));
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
    const bd = await bdOf(auth);
    const mapping = batch.mapping as Record<string, string>;
    const opts = batch.options as { dateOrder: "MDY" | "DMY" | "YMD" };
    const types = await db.select().from(s.roomTypes).where(eq(s.roomTypes.propertyId, auth.propertyId));
    const roomNums = await db.select().from(s.rooms).where(eq(s.rooms.propertyId, auth.propertyId));
    const checkOpts = { dateOrder: opts.dateOrder ?? "MDY", roomTypeCodes: new Set(types.map((t) => t.code)), roomNumbers: new Set(roomNums.map((r) => r.number)), businessDate: bd };

    const rows = await db.select().from(s.importStagingRows).where(and(eq(s.importStagingRows.importBatchId, id), eq(s.importStagingRows.status, "mapped")))
      .orderBy(asc(s.importStagingRows.rowNumber));
    let imported = 0, failed = 0, balance = 0;
    for (const r of rows) {
      const v: any = checkRow(entity, r.raw as Record<string, string>, mapping, checkOpts).value;
      try {
        // One row per transaction: a bad row doesn't undo the good ones.
        const targetId = await db.transaction(async (tx) => {
          const tid = entity === "guests" ? await importGuest(tx, auth, v.guest) : await importReservation(tx, auth, v, bd, batch.id, r.rowNumber, types, roomNums);
          await tx.update(s.importStagingRows).set({ status: "imported", targetId: tid, errors: null }).where(eq(s.importStagingRows.id, r.id));
          return tid;
        });
        if (targetId) { imported++; if (v.balanceCents) balance += v.balanceCents; }
      } catch (e: any) {
        failed++;
        const code = e?.cause?.code ?? e?.code;
        const msg = code === "23P01" ? `room ${v.room} is already booked for those nights` : code === "23505" ? "already exists" : e?.message ?? String(e);
        await db.update(s.importStagingRows).set({ status: "error", errors: [msg] }).where(eq(s.importStagingRows.id, r.id));
      }
    }
    const importedTotals = { imported, failed, balanceCents: balance };
    await db.update(s.importBatches).set({ status: "imported", importedTotals, importedAt: new Date() }).where(eq(s.importBatches.id, id));
    await writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "import.committed", subjectType: "import_batch", subjectId: id, after: { entity, ...importedTotals, expectedBalanceCents: (batch.sourceTotals as any)?.balanceCentsToImport ?? 0 }, ipAddress: req.ip });
    return { ...importedTotals, expectedBalanceCents: (batch.sourceTotals as any)?.balanceCentsToImport ?? 0, counts: await counts(id) };
  });
};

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
  types: (typeof s.roomTypes.$inferSelect)[], rooms: (typeof s.rooms.$inferSelect)[]) {
  const type = types.find((t) => t.code === v.roomType)!;
  const room = v.room ? rooms.find((r) => r.number === v.room) : null;
  if (room && room.roomTypeId !== type.id) throw new Error(`room ${room.number} is ${types.find((t) => t.id === room.roomTypeId)?.code} in OnePMS, not ${type.code}`);
  if (v.adults + v.children > type.maxOccupancy) throw new Error(`${type.code} holds at most ${type.maxOccupancy} guests`);
  const inHouse = v.status === "checked_in";
  if (inHouse && room?.serviceStatus !== "in_service") throw new Error(`room ${room?.number} is out of order in OnePMS`);

  const guestId = await findOrCreateGuest(tx, auth, v.guest);
  const nights = nightsBetween(v.arrival, v.departure);
  const plans = await ratePlansWithPrices(tx, auth.propertyId);
  const plan = (v.rateCode && plans.find((p) => p.code === v.rateCode)) || pickRatePlan(plans, nights.length, type.id).plan;
  if (!plan) throw new Error("no rate code available");
  // Nights Jonas already charged (in-house guests) aren't priced again here.
  const future = inHouse ? nights.filter((d) => d >= bd) : nights;
  const priced = v.rateCents != null ? future.map((date) => ({ date, rateCents: v.rateCents })) : await nightlyRates(tx, auth.propertyId, type.id, future, plan.id);

  await adjustInventory(tx, auth.propertyId, type.id, inHouse ? maxDate(bd, v.arrival) : v.arrival, v.departure, 1);
  const [res] = await tx.insert(s.reservations).values({
    propertyId: auth.propertyId, confirmationNumber: newConfirmation(), legacyConfirmation: v.confirmation, status: v.status, primaryGuestId: guestId,
    arrivalDate: v.arrival, departureDate: v.departure, adults: v.adults, children: v.children, channel: "direct",
    comments: [v.comments, v.source ? `Jonas source: ${v.source}` : null, v.market ? `Jonas market: ${v.market}` : null].filter(Boolean).join(" · ") || null,
    licensePlate: v.licensePlate, ratePlanLocked: v.rateCents != null || !!v.rateCode, rateOverrideCents: v.rateCents,
    checkedInAt: inHouse ? new Date() : null, createdBy: auth.user.id,
  }).returning();
  const [rr] = await tx.insert(s.reservationRooms).values({
    reservationId: res!.id, roomTypeId: type.id, ratePlanId: plan.id, roomId: room?.id ?? null, startDate: v.arrival, endDate: v.departure,
  }).returning();
  if (priced.length) await tx.insert(s.reservationNightlyRates).values(priced.map((p) => ({ reservationRoomId: rr!.id, stayDate: p.date, amountCents: p.rateCents })));
  await tx.insert(s.reservationOccupants).values({ reservationId: res!.id, guestId, role: "primary" });
  await tx.insert(s.reservationEvents).values({ reservationId: res!.id, eventType: "imported", toStatus: v.status, details: { from: "Jonas Chorum", confirmation: v.confirmation, batchId, row: rowNumber }, actorUserId: auth.user.id });

  if (v.balanceCents) {
    const folio = await getOrCreateFolio(tx, auth.propertyId, res!.id);
    await post(tx, {
      propertyId: auth.propertyId, folioId: folio.id, kind: "adjustment", transactionCode: "OPEN-BAL",
      description: `Opening balance from Jonas (conf ${v.confirmation})`, amountCents: v.balanceCents, businessDate: bd,
      postingKey: `import:${batchId}:${rowNumber}`, postedBy: auth.user.id, postedBySystem: "jonas_import",
    });
  }
  return res!.id;
}
