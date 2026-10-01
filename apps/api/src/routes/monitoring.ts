/**
 * Super Admin → Errors (built-in error monitoring) and the public bot-check
 * setting the sign-in and website forms need.
 */
import type { FastifyPluginAsync } from "fastify";
import { desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, requireSuperAdmin } from "../auth.js";
import { writeAudit } from "../audit.js";
import { captchaSiteKey } from "../captcha.js";
import { markErrorFixed } from "../errorLog.js";

export const monitoringRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  /** Whether forms must show the Cloudflare Turnstile check, and its public site key. */
  app.get("/public/captcha", async () => ({ siteKey: ctx.captcha.enabled ? captchaSiteKey() ?? "test-site-key" : null }));

  app.get("/platform/errors", async (req) => {
    requireSuperAdmin(req);
    const rows = await db.select().from(s.errorEvents).orderBy(sql`${s.errorEvents.resolvedAt} is not null`, desc(s.errorEvents.lastSeenAt)).limit(300);
    const [open] = await db.select({ n: sql<number>`count(*)::int` }).from(s.errorEvents).where(isNull(s.errorEvents.resolvedAt));
    return { open: open!.n, rows };
  });

  app.post("/platform/errors/:id/fixed", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [row] = await db.select({ id: s.errorEvents.id }).from(s.errorEvents).where(eq(s.errorEvents.id, id));
    if (!row) throw new HttpError(404, "Error not found");
    await markErrorFixed(db, id);
    await writeAudit(db, { propertyId: null, actorUserId: auth.user.id, action: "platform.error_marked_fixed", subjectType: "error_event", subjectId: id, ipAddress: req.ip });
    return { ok: true };
  });
};
