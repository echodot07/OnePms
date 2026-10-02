/**
 * Task Center: assignable to-dos for the team.
 *
 * A task is addressed like a notification — to one person (assignedUserId) or
 * to everyone holding a permission (audiencePermission). Anyone with task.view
 * sees the tasks meant for them; task.manage can create, assign and edit any
 * task. The person a task is assigned to can always move it forward (start,
 * complete) without task.manage. The Automation Engine opens tasks with
 * source = "automation".
 */
import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";

const CATEGORIES = ["front_desk", "housekeeping", "maintenance", "manager", "general"] as const;
const PRIORITIES = ["low", "normal", "high", "urgent"] as const;
const OPEN_STATES = ["open", "assigned", "in_progress"] as const;

/** Tasks this person may see: assigned to them, or unassigned to a permission they hold. */
const visible = (auth: AuthContext) => and(
  eq(s.tasks.propertyId, auth.propertyId),
  or(
    eq(s.tasks.assignedUserId, auth.user.id),
    and(isNull(s.tasks.assignedUserId), or(isNull(s.tasks.audiencePermission), inArray(s.tasks.audiencePermission, [...auth.permissions, "__none__"]))),
  ),
);

/** Create the task-center task and notify whoever it lands on. Shared with the Automation Engine. */
export async function openTask(ctx: Ctx, propertyId: string, t: {
  title: string; detail?: string | null; category?: string; priority?: string;
  assignedUserId?: string | null; audiencePermission?: string | null; dueAt?: Date | null;
  reservationId?: string | null; roomId?: string | null; source?: string; createdBy?: string | null;
}) {
  const [row] = await ctx.db.insert(s.tasks).values({
    propertyId, title: t.title, detail: t.detail ?? null, category: t.category ?? "general", priority: t.priority ?? "normal",
    status: t.assignedUserId ? "assigned" : "open", assignedUserId: t.assignedUserId ?? null, audiencePermission: t.audiencePermission ?? null,
    dueAt: t.dueAt ?? null, reservationId: t.reservationId ?? null, roomId: t.roomId ?? null, source: t.source ?? "manual", createdBy: t.createdBy ?? null,
  }).returning();
  await ctx.db.insert(s.notifications).values({
    propertyId, userId: t.assignedUserId ?? null, audiencePermission: t.assignedUserId ? null : (t.audiencePermission ?? "task.view"),
    severity: t.priority === "urgent" ? "critical" : t.priority === "high" ? "warning" : "info",
    title: `New task: ${t.title}`, body: t.detail ?? null, linkPath: "#/tasks",
  });
  return row!;
}

export const taskRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  app.get("/tasks", { preHandler: can("task.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({
      scope: z.enum(["mine", "all"]).default("all"),
      status: z.enum(["open", "done", "all"]).default("open"),
      category: z.enum(CATEGORIES).optional(),
    }).parse(req.query);
    const where = [visible(auth)];
    if (q.scope === "mine") where.push(eq(s.tasks.assignedUserId, auth.user.id));
    if (q.status === "open") where.push(inArray(s.tasks.status, [...OPEN_STATES]));
    else if (q.status === "done") where.push(inArray(s.tasks.status, ["done", "cancelled"]));
    if (q.category) where.push(eq(s.tasks.category, q.category));
    const assignee = alias(s.users, "assignee");
    const rows = await db.select({
      id: s.tasks.id, title: s.tasks.title, detail: s.tasks.detail, category: s.tasks.category, priority: s.tasks.priority, status: s.tasks.status,
      assignedUserId: s.tasks.assignedUserId, assignedName: assignee.displayName, audiencePermission: s.tasks.audiencePermission,
      dueAt: s.tasks.dueAt, reservationId: s.tasks.reservationId, roomId: s.tasks.roomId, source: s.tasks.source, completedAt: s.tasks.completedAt, createdAt: s.tasks.createdAt,
    }).from(s.tasks).leftJoin(assignee, eq(assignee.id, s.tasks.assignedUserId)).where(and(...where))
      .orderBy(sql`case ${s.tasks.priority} when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end`, sql`${s.tasks.dueAt} asc nulls last`, desc(s.tasks.createdAt))
      .limit(300);
    return rows;
  });

  /** Counts for the nav badge and dashboard: open tasks for me, and how many are overdue. */
  app.get("/tasks/summary", { preHandler: can("task.view") }, async (req) => {
    const auth = requireAuth(req);
    const now = new Date();
    const open = and(visible(auth), inArray(s.tasks.status, [...OPEN_STATES]));
    const [{ n: openCount }] = await db.select({ n: sql<number>`count(*)::int` }).from(s.tasks).where(open) as [{ n: number }];
    const [{ n: overdue }] = await db.select({ n: sql<number>`count(*)::int` }).from(s.tasks).where(and(open, lt(s.tasks.dueAt, now))) as [{ n: number }];
    const [{ n: mine }] = await db.select({ n: sql<number>`count(*)::int` }).from(s.tasks).where(and(eq(s.tasks.propertyId, auth.propertyId), eq(s.tasks.assignedUserId, auth.user.id), inArray(s.tasks.status, [...OPEN_STATES]))) as [{ n: number }];
    return { open: openCount, overdue, mine };
  });

  /** Active staff on this property, for the "assign to" picker (task.manage, not settings.users). */
  app.get("/tasks/assignees", { preHandler: can("task.manage") }, async (req) => {
    const auth = requireAuth(req);
    const rows = await db.select({ id: s.users.id, name: s.users.displayName, role: s.roles.name })
      .from(s.memberships)
      .innerJoin(s.users, eq(s.users.id, s.memberships.userId))
      .innerJoin(s.roles, eq(s.roles.id, s.memberships.roleId))
      .where(and(eq(s.memberships.propertyId, auth.propertyId), eq(s.memberships.isActive, true), eq(s.users.isActive, true)))
      .orderBy(s.users.displayName);
    return rows;
  });

  app.post("/tasks", { preHandler: can("task.manage") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      title: z.string().trim().min(1).max(200),
      detail: z.string().trim().max(2000).optional(),
      category: z.enum(CATEGORIES).default("general"),
      priority: z.enum(PRIORITIES).default("normal"),
      assignedUserId: z.uuid().nullable().optional(),
      audiencePermission: z.string().trim().max(60).nullable().optional(),
      dueAt: z.iso.datetime().nullable().optional(),
      reservationId: z.uuid().nullable().optional(),
      roomId: z.uuid().nullable().optional(),
    }).parse(req.body);
    if (b.assignedUserId) await assertSameProperty(db, auth.propertyId, b.assignedUserId);
    const row = await openTask(ctx, auth.propertyId, {
      title: b.title, detail: b.detail ?? null, category: b.category, priority: b.priority,
      assignedUserId: b.assignedUserId ?? null, audiencePermission: b.audiencePermission ?? null,
      dueAt: b.dueAt ? new Date(b.dueAt) : null, reservationId: b.reservationId ?? null, roomId: b.roomId ?? null, createdBy: auth.user.id,
    });
    return row;
  });

  app.patch("/tasks/:id", async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({
      title: z.string().trim().min(1).max(200).optional(),
      detail: z.string().trim().max(2000).nullable().optional(),
      category: z.enum(CATEGORIES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      status: z.enum(["open", "assigned", "in_progress", "done", "cancelled"]).optional(),
      assignedUserId: z.uuid().nullable().optional(),
      audiencePermission: z.string().trim().max(60).nullable().optional(),
      dueAt: z.iso.datetime().nullable().optional(),
    }).parse(req.body);
    const [task] = await db.select().from(s.tasks).where(and(eq(s.tasks.id, id), visible(auth)));
    if (!task) throw new HttpError(404, "Task not found");
    const manages = auth.permissions.has("task.manage");
    const isAssignee = task.assignedUserId === auth.user.id;
    // The assignee can move their own task forward; everything else needs task.manage.
    const onlyStatus = Object.keys(b).length === 1 && b.status !== undefined;
    if (!manages && !(isAssignee && onlyStatus && ["in_progress", "done"].includes(b.status!))) {
      throw new HttpError(403, "You can only update tasks assigned to you (start or complete them).");
    }
    if (b.assignedUserId) await assertSameProperty(db, auth.propertyId, b.assignedUserId);
    const set: Record<string, unknown> = { updatedAt: new Date() };
    for (const k of ["title", "detail", "category", "priority", "audiencePermission"] as const) if (b[k] !== undefined) set[k] = b[k];
    if (b.dueAt !== undefined) set.dueAt = b.dueAt ? new Date(b.dueAt) : null;
    if (b.assignedUserId !== undefined) { set.assignedUserId = b.assignedUserId; if (b.assignedUserId && task.status === "open") set.status = "assigned"; }
    if (b.status !== undefined) {
      set.status = b.status;
      if (b.status === "done") { set.completedBy = auth.user.id; set.completedAt = new Date(); }
      else { set.completedBy = null; set.completedAt = null; }
    }
    const [row] = await db.update(s.tasks).set(set).where(eq(s.tasks.id, id)).returning();
    // Tell someone newly assigned.
    if (b.assignedUserId && b.assignedUserId !== task.assignedUserId) {
      await db.insert(s.notifications).values({ propertyId: auth.propertyId, userId: b.assignedUserId, severity: "info", title: `Task assigned to you: ${row!.title}`, linkPath: "#/tasks" });
    }
    return row;
  });
};

async function assertSameProperty(db: Ctx["db"], propertyId: string, userId: string) {
  const [m] = await db.select({ id: s.memberships.id }).from(s.memberships).where(and(eq(s.memberships.userId, userId), eq(s.memberships.propertyId, propertyId), eq(s.memberships.isActive, true)));
  if (!m) throw new HttpError(400, "That person isn't on this property's staff.");
}
