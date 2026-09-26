/** Housekeeping board and maintenance work orders. */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { nightsBetween } from "../domain/dates.js";
import { blockRoom, changeBlockEnd, releaseBlock, setRoomHk } from "../domain/rooms.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Id = z.object({ id: z.uuid() });
const TASK_TYPES = ["checkout_clean", "stayover", "deep_clean", "touch_up", "linen_change"] as const;

export const operationsRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const bdOf = async (auth: AuthContext) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return businessDate(ctx, auth.propertyId, p!.tz);
  };
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, subjectType: string, subjectId: string, after: object) =>
    ({ propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType, subjectId, after, ipAddress: req.ip });

  /** Staff whose role can do a permission (for "assign to" lists). */
  const staffWith = (propertyId: string, perm: string) => db.selectDistinct({ id: s.users.id, name: s.users.displayName })
    .from(s.memberships).innerJoin(s.users, eq(s.users.id, s.memberships.userId))
    .innerJoin(s.rolePermissions, eq(s.rolePermissions.roleId, s.memberships.roleId))
    .where(and(eq(s.memberships.propertyId, propertyId), eq(s.memberships.isActive, true), eq(s.users.isActive, true), eq(s.rolePermissions.permissionCode, perm)))
    .orderBy(asc(s.users.displayName));

  // ================================================================ Housekeeping
  app.get("/housekeeping", { preHandler: can("housekeeping.view") }, async (req) => {
    const auth = requireAuth(req);
    const bd = await bdOf(auth);
    const q = z.object({ date: IsoDate.optional() }).parse(req.query);
    const date = q.date ?? bd;
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));

    const rooms = await db.select({
      id: s.rooms.id, number: s.rooms.number, floor: s.rooms.floor, roomTypeCode: s.roomTypes.code,
      housekeepingStatus: s.rooms.housekeepingStatus, serviceStatus: s.rooms.serviceStatus,
    }).from(s.rooms).innerJoin(s.roomTypes, eq(s.roomTypes.id, s.rooms.roomTypeId))
      .where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true)))
      .orderBy(sql`length(${s.rooms.number})`, asc(s.rooms.number));

    const stays = await db.select({
      roomId: s.reservationRooms.roomId, status: s.reservations.status, arrival: s.reservations.arrivalDate, departure: s.reservations.departureDate,
      guest: sql<string>`${s.guests.firstName} || ' ' || ${s.guests.lastName}`, reservationId: s.reservations.id,
    }).from(s.reservationRooms)
      .innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
      .innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
      .where(and(eq(s.reservations.propertyId, auth.propertyId), ne(s.reservationRooms.state, "cancelled"),
        sql`${s.reservationRooms.startDate} <= ${date}`, sql`${s.reservationRooms.endDate} >= ${date}`,
        sql`${s.reservations.status} in ('confirmed','checked_in','checked_out')`));

    const assignee = alias(s.users, "assignee");
    const tasks = await db.select({ task: s.housekeepingTasks, assigneeName: assignee.displayName }).from(s.housekeepingTasks)
      .leftJoin(assignee, eq(assignee.id, s.housekeepingTasks.assignedTo))
      .where(and(eq(s.housekeepingTasks.propertyId, auth.propertyId), eq(s.housekeepingTasks.taskDate, date), ne(s.housekeepingTasks.status, "cancelled")));

    const board = rooms.map((r) => {
      const here = stays.filter((x) => x.roomId === r.id);
      const inHouse = here.find((x) => x.status === "checked_in" && x.departure > date);
      const departing = here.find((x) => x.departure === date && (x.status === "checked_in" || x.status === "checked_out"));
      const arriving = here.find((x) => x.status === "confirmed" && x.arrival === date);
      const occupancy = departing ? (departing.status === "checked_out" ? "departed" : "due_out") : inHouse ? "stayover" : arriving ? "arriving" : "vacant";
      return {
        ...r, occupancy,
        guest: (departing ?? inHouse ?? arriving)?.guest ?? null,
        arrivingGuest: arriving && (departing || inHouse) ? arriving.guest : null,
        tasks: tasks.filter((t) => t.task.roomId === r.id).map((t) => ({ ...t.task, assigneeName: t.assigneeName })),
      };
    });
    return {
      date, businessDate: bd, stayoverServiceDays: prop!.stayoverServiceDays, rooms: board,
      housekeepers: await staffWith(auth.propertyId, "housekeeping.update"),
    };
  });

  /**
   * Builds the day's list (safe to run again, never duplicates):
   *  - departures and dirty vacant rooms → checkout clean
   *  - in-house guests every N nights (Settings) → stayover
   */
  app.post("/housekeeping/generate", { preHandler: can("housekeeping.update") }, async (req) => {
    const auth = requireAuth(req);
    const date = await bdOf(auth);
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return db.transaction(async (tx) => {
      const rooms = await tx.select().from(s.rooms).where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true), eq(s.rooms.serviceStatus, "in_service")));
      const stays = await tx.select({ roomId: s.reservationRooms.roomId, status: s.reservations.status, arrival: s.reservations.arrivalDate, departure: s.reservations.departureDate })
        .from(s.reservationRooms).innerJoin(s.reservations, eq(s.reservations.id, s.reservationRooms.reservationId))
        .where(and(eq(s.reservations.propertyId, auth.propertyId), eq(s.reservationRooms.state, "active"),
          sql`${s.reservations.status} in ('checked_in','checked_out')`, sql`${s.reservationRooms.startDate} <= ${date}`, sql`${s.reservationRooms.endDate} >= ${date}`));
      const wanted: { roomId: string; taskType: string; priority: number }[] = [];
      for (const r of rooms) {
        const here = stays.filter((x) => x.roomId === r.id);
        const departing = here.find((x) => x.departure === date);
        const inHouse = here.find((x) => x.status === "checked_in" && x.departure > date);
        if (departing || (!inHouse && r.housekeepingStatus === "dirty")) wanted.push({ roomId: r.id, taskType: "checkout_clean", priority: 2 });
        else if (inHouse) {
          const nightsIn = nightsBetween(inHouse.arrival, date).length;
          if (nightsIn > 0 && nightsIn % prop!.stayoverServiceDays === 0) wanted.push({ roomId: r.id, taskType: "stayover", priority: 1 });
        }
      }
      if (!wanted.length) return { created: 0 };
      const rows = await tx.insert(s.housekeepingTasks).values(wanted.map((w) => ({ ...w, propertyId: auth.propertyId, taskDate: date })))
        .onConflictDoNothing().returning();
      await writeAudit(tx, audit(auth, req, "housekeeping.generated", "housekeeping", date, { created: rows.length }));
      return { created: rows.length };
    });
  });

  app.post("/housekeeping/tasks", { preHandler: can("housekeeping.update") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ roomId: z.uuid(), taskType: z.enum(TASK_TYPES), notes: z.string().trim().max(500).optional(), assignedTo: z.uuid().nullable().optional() }).parse(req.body);
    const date = await bdOf(auth);
    const [room] = await db.select().from(s.rooms).where(and(eq(s.rooms.id, b.roomId), eq(s.rooms.propertyId, auth.propertyId)));
    if (!room) throw new HttpError(404, "Room not found");
    const [row] = await db.insert(s.housekeepingTasks).values({
      propertyId: auth.propertyId, roomId: b.roomId, taskDate: date, taskType: b.taskType, notes: b.notes ?? null,
      assignedTo: b.assignedTo ?? null, status: b.assignedTo ? "assigned" : "open",
    }).onConflictDoNothing().returning();
    if (!row) throw new HttpError(409, `Room ${room.number} already has that task today`);
    return row;
  });

  /** Assign, start, finish or cancel a cleaning task. Finishing marks the room clean. */
  app.patch("/housekeeping/tasks/:id", { preHandler: can("housekeeping.update") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      assignedTo: z.uuid().nullable(), status: z.enum(["open", "assigned", "in_progress", "done", "cancelled"]),
      notes: z.string().trim().max(500).nullable(), priority: z.number().int().min(0).max(5),
    }).partial().strict().parse(req.body);
    return db.transaction(async (tx) => {
      const [t] = await tx.select().from(s.housekeepingTasks).where(and(eq(s.housekeepingTasks.id, id), eq(s.housekeepingTasks.propertyId, auth.propertyId))).for("update");
      if (!t) throw new HttpError(404, "Task not found");
      const set: Partial<typeof s.housekeepingTasks.$inferInsert> = { updatedAt: new Date() };
      if (b.assignedTo !== undefined) {
        set.assignedTo = b.assignedTo;
        if (t.status === "open" || t.status === "assigned") set.status = b.assignedTo ? "assigned" : "open";
      }
      if (b.notes !== undefined) set.notes = b.notes;
      if (b.priority !== undefined) set.priority = b.priority;
      if (b.status && b.status !== t.status) {
        set.status = b.status;
        if (b.status === "in_progress") { set.startedAt = new Date(); await setRoomHk(tx, t.roomId, "in_progress", auth.user.id, `Cleaning started (${t.taskType.replace("_", " ")})`); }
        if (b.status === "done") { set.completedAt = new Date(); await setRoomHk(tx, t.roomId, "clean", auth.user.id, `Cleaned (${t.taskType.replace("_", " ")})`); }
        if (!set.assignedTo && !t.assignedTo && (b.status === "in_progress" || b.status === "done")) set.assignedTo = auth.user.id;
      }
      const [row] = await tx.update(s.housekeepingTasks).set(set).where(eq(s.housekeepingTasks.id, id)).returning();
      return row;
    });
  });

  /** Supervisor check. Pass → inspected. Fail → back to dirty, task reopened. */
  app.post("/housekeeping/tasks/:id/inspect", { preHandler: can("housekeeping.inspect") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ passed: z.boolean(), notes: z.string().trim().max(500).optional() }).parse(req.body);
    if (!b.passed && !b.notes) throw new HttpError(400, "Say what needs fixing");
    return db.transaction(async (tx) => {
      const [t] = await tx.select().from(s.housekeepingTasks).where(and(eq(s.housekeepingTasks.id, id), eq(s.housekeepingTasks.propertyId, auth.propertyId))).for("update");
      if (!t) throw new HttpError(404, "Task not found");
      if (t.status !== "done") throw new HttpError(409, "Inspect after the room is cleaned");
      await tx.insert(s.inspections).values({ housekeepingTaskId: id, roomId: t.roomId, inspectorId: auth.user.id, passed: b.passed, notes: b.notes ?? null });
      if (b.passed) await setRoomHk(tx, t.roomId, "inspected", auth.user.id, "Inspection passed");
      else {
        await setRoomHk(tx, t.roomId, "dirty", auth.user.id, `Inspection failed: ${b.notes}`);
        await tx.update(s.housekeepingTasks).set({ status: t.assignedTo ? "assigned" : "open", completedAt: null, notes: `Redo: ${b.notes}`, updatedAt: new Date() }).where(eq(s.housekeepingTasks.id, id));
      }
      return { ok: true };
    });
  });

  // ================================================================ Maintenance
  app.get("/maintenance", { preHandler: can("maintenance.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ view: z.enum(["open", "done", "all"]).default("open") }).parse(req.query);
    const assignee = alias(s.users, "assignee");
    const reporter = alias(s.users, "reporter");
    const bd = await bdOf(auth);
    const rows = await db.select({ t: s.maintenanceTickets, roomNumber: s.rooms.number, assigneeName: assignee.displayName, reporterName: reporter.displayName })
      .from(s.maintenanceTickets)
      .leftJoin(s.rooms, eq(s.rooms.id, s.maintenanceTickets.roomId))
      .leftJoin(assignee, eq(assignee.id, s.maintenanceTickets.assignedTo))
      .leftJoin(reporter, eq(reporter.id, s.maintenanceTickets.reportedBy))
      .where(and(eq(s.maintenanceTickets.propertyId, auth.propertyId),
        q.view === "open" ? inArray(s.maintenanceTickets.status, ["open", "assigned", "in_progress"]) : q.view === "done" ? inArray(s.maintenanceTickets.status, ["done", "cancelled"]) : sql`true`))
      .orderBy(sql`case ${s.maintenanceTickets.priority} when 'urgent' then 0 when 'normal' then 1 else 2 end`, desc(s.maintenanceTickets.createdAt))
      .limit(300);
    const blocks = await db.select().from(s.roomBlocks).where(and(eq(s.roomBlocks.propertyId, auth.propertyId), isNull(s.roomBlocks.releasedAt)));
    return {
      businessDate: bd,
      tickets: rows.map((r) => ({ ...r.t, roomNumber: r.roomNumber, assigneeName: r.assigneeName, reporterName: r.reporterName, block: blocks.find((b) => b.maintenanceTicketId === r.t.id) ?? null })),
      technicians: await staffWith(auth.propertyId, "maintenance.update"),
      rooms: await db.select({ id: s.rooms.id, number: s.rooms.number }).from(s.rooms).where(and(eq(s.rooms.propertyId, auth.propertyId), eq(s.rooms.isActive, true))).orderBy(sql`length(${s.rooms.number})`, asc(s.rooms.number)),
    };
  });

  app.post("/maintenance", { preHandler: can("maintenance.update") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      roomId: z.uuid().nullable().optional(), location: z.string().trim().max(100).optional(),
      category: z.enum(["hvac", "plumbing", "electrical", "appliance", "furniture", "tv_internet", "door_lock", "pest", "other"]),
      priority: z.enum(["low", "normal", "urgent"]), description: z.string().trim().min(3).max(2000),
      assignedTo: z.uuid().nullable().optional(),
      /** Take the room out of order until this date. */
      outOfOrderUntil: IsoDate.optional(),
    }).parse(req.body);
    if (!b.roomId && !b.location) throw new HttpError(400, "Pick a room or say where the problem is");
    if (b.outOfOrderUntil && !b.roomId) throw new HttpError(400, "Pick the room to take out of order");
    if (b.outOfOrderUntil && !auth.permissions.has("room.block")) throw new HttpError(403, "You can't take rooms out of order");
    const bd = await bdOf(auth);
    return db.transaction(async (tx) => {
      const [t] = await tx.insert(s.maintenanceTickets).values({
        propertyId: auth.propertyId, roomId: b.roomId ?? null, location: b.location ?? null, category: b.category, priority: b.priority,
        description: b.description, assignedTo: b.assignedTo ?? null, status: b.assignedTo ? "assigned" : "open", reportedBy: auth.user.id,
      }).returning();
      if (b.outOfOrderUntil) {
        await blockRoom(tx, { propertyId: auth.propertyId, roomId: b.roomId!, start: bd, end: b.outOfOrderUntil, reason: `Maintenance: ${b.description.slice(0, 80)}`, ticketId: t!.id, userId: auth.user.id, businessDate: bd });
      }
      await writeAudit(tx, audit(auth, req, "maintenance.created", "maintenance_ticket", t!.id, { category: b.category, priority: b.priority, roomId: b.roomId ?? null, outOfOrderUntil: b.outOfOrderUntil ?? null }));
      return t;
    });
  });

  app.patch("/maintenance/:id", { preHandler: can("maintenance.update") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      assignedTo: z.uuid().nullable(), status: z.enum(["open", "assigned", "in_progress", "done", "cancelled"]),
      priority: z.enum(["low", "normal", "urgent"]), resolution: z.string().trim().max(2000).nullable(),
      costCents: z.number().int().min(0).max(100_000_00).nullable(),
      /** Out-of-order block: new end date, or put the room back in service now. */
      outOfOrderUntil: IsoDate, backInService: z.literal(true),
    }).partial().strict().parse(req.body);
    const bd = await bdOf(auth);
    return db.transaction(async (tx) => {
      const [t] = await tx.select().from(s.maintenanceTickets).where(and(eq(s.maintenanceTickets.id, id), eq(s.maintenanceTickets.propertyId, auth.propertyId))).for("update");
      if (!t) throw new HttpError(404, "Work order not found");
      if (b.status === "done" && !b.resolution && !t.resolution) throw new HttpError(400, "Say what was done");
      const set: Partial<typeof s.maintenanceTickets.$inferInsert> = { updatedAt: new Date() };
      for (const k of ["assignedTo", "priority", "resolution", "costCents"] as const) if (b[k] !== undefined) (set as any)[k] = b[k];
      if (b.status) { set.status = b.status; if (b.status === "done") set.completedAt = new Date(); }
      else if (b.assignedTo !== undefined && (t.status === "open" || t.status === "assigned")) set.status = b.assignedTo ? "assigned" : "open";
      const [row] = await tx.update(s.maintenanceTickets).set(set).where(eq(s.maintenanceTickets.id, id)).returning();

      const [block] = await tx.select().from(s.roomBlocks).where(and(eq(s.roomBlocks.maintenanceTicketId, id), isNull(s.roomBlocks.releasedAt)));
      if ((b.outOfOrderUntil || b.backInService) && !auth.permissions.has("room.block")) throw new HttpError(403, "You can't change out-of-order rooms");
      if (b.backInService && block) await releaseBlock(tx, block.id, bd, auth.user.id, "Work order fixed");
      else if (b.outOfOrderUntil) {
        if (block) await changeBlockEnd(tx, block.id, b.outOfOrderUntil, bd);
        else if (t.roomId) await blockRoom(tx, { propertyId: auth.propertyId, roomId: t.roomId, start: bd, end: b.outOfOrderUntil, reason: `Maintenance: ${t.description.slice(0, 80)}`, ticketId: id, userId: auth.user.id, businessDate: bd });
      }
      await writeAudit(tx, audit(auth, req, "maintenance.updated", "maintenance_ticket", id, { ...b }));
      return row;
    });
  });
};
