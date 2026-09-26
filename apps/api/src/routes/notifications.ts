import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { requireAuth, type AuthContext } from "../auth.js";

/** Alerts for the signed-in person: sent to them, or to everyone with a permission they have. */
export const notificationRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const mine = (auth: AuthContext) => and(
    eq(s.notifications.propertyId, auth.propertyId),
    or(eq(s.notifications.userId, auth.user.id),
      and(isNull(s.notifications.userId), or(isNull(s.notifications.audiencePermission), inArray(s.notifications.audiencePermission, [...auth.permissions, "__none__"])))),
  );

  app.get("/notifications", async (req) => {
    const auth = requireAuth(req);
    const rows = await db.select().from(s.notifications).where(mine(auth)).orderBy(sql`${s.notifications.readAt} is not null`, desc(s.notifications.createdAt)).limit(30);
    return { unread: rows.filter((r) => !r.readAt).length, rows };
  });

  app.post("/notifications/:id/read", async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    await db.update(s.notifications).set({ readAt: new Date() }).where(and(eq(s.notifications.id, id), mine(auth)));
    return { ok: true };
  });

  app.post("/notifications/read-all", async (req) => {
    const auth = requireAuth(req);
    await db.update(s.notifications).set({ readAt: new Date() }).where(and(mine(auth), isNull(s.notifications.readAt)));
    return { ok: true };
  });
};
