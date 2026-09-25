import type { FastifyPluginAsync } from "fastify";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import {
  HttpError, SESSION_COOKIE, SESSION_HOURS, checkLockout, clearFailures, createSession,
  hashPassword, passwordProblem, recordFailure, requireAuth, verifyPassword, sha256,
} from "../auth.js";
import { writeAudit } from "../audit.js";
import { timingSafeEqual } from "node:crypto";

const Email = z.string().trim().toLowerCase().pipe(z.email());

export const authRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const cookieOpts = {
    path: "/", httpOnly: true, sameSite: "strict" as const, secure: ctx.secureCookies, maxAge: SESSION_HOURS * 3600,
  };

  const userCount = async () => Number((await db.select({ n: sql<number>`count(*)` }).from(s.users))[0]?.n ?? 0);

  app.get("/setup/status", async () => ({ needsSetup: (await userCount()) === 0 }));

  /** First run only: creates the Owner account. Needs the code printed in the server log. */
  app.post("/setup", async (req, reply) => {
    const body = z.object({
      code: z.string(), email: Email, displayName: z.string().trim().min(1), password: z.string(),
    }).parse(req.body);
    if ((await userCount()) > 0) throw new HttpError(409, "Setup is already complete.");
    const a = Buffer.from(sha256(body.code.trim().toUpperCase()));
    const b = Buffer.from(sha256(ctx.setupCode ?? "\0"));
    if (!ctx.setupCode || !timingSafeEqual(a, b)) throw new HttpError(403, "Setup code is wrong. Check the server log.");
    const problem = passwordProblem(body.password);
    if (problem) throw new HttpError(400, problem);

    const [property] = await db.select().from(s.properties).where(eq(s.properties.code, "WELHAZ"));
    const [ownerRole] = await db.select().from(s.roles).where(eq(s.roles.name, "Owner"));
    if (!property || !ownerRole) throw new HttpError(500, "Seed data missing");

    const user = await db.transaction(async (tx) => {
      const [u] = await tx.insert(s.users).values({
        email: body.email, displayName: body.displayName, passwordHash: await hashPassword(body.password),
      }).returning();
      await tx.insert(s.memberships).values({ userId: u!.id, propertyId: property.id, roleId: ownerRole.id });
      await writeAudit(tx, {
        propertyId: property.id, actorUserId: u!.id, action: "setup.owner_created",
        subjectType: "user", subjectId: u!.id, after: { email: u!.email }, ipAddress: req.ip,
      });
      return u!;
    });
    ctx.setupCode = null;
    reply.setCookie(SESSION_COOKIE, await createSession(db, user.id, req), cookieOpts);
    return { ok: true };
  });

  app.post("/auth/login", async (req, reply) => {
    const body = z.object({ email: Email, password: z.string() }).parse(req.body);
    const key = `${body.email}|${req.ip}`;
    checkLockout(key);
    const [user] = await db.select().from(s.users).where(eq(s.users.email, body.email));
    const ok = user?.isActive && (await verifyPassword(body.password, user.passwordHash));
    if (!user || !ok) {
      recordFailure(key);
      await writeAudit(db, {
        propertyId: null, actorUserId: user?.id ?? null, action: "auth.login_failed",
        subjectType: "user", subjectId: body.email, ipAddress: req.ip,
      });
      throw new HttpError(401, "Email or password is wrong.");
    }
    clearFailures(key);
    await db.update(s.users).set({ lastLoginAt: new Date() }).where(eq(s.users.id, user.id));
    await writeAudit(db, { propertyId: null, actorUserId: user.id, action: "auth.login", subjectType: "user", subjectId: user.id, ipAddress: req.ip });
    reply.setCookie(SESSION_COOKIE, await createSession(db, user.id, req), cookieOpts);
    return { ok: true };
  });

  app.post("/auth/logout", async (req, reply) => {
    if (req.auth) await db.update(s.sessions).set({ revokedAt: new Date() }).where(eq(s.sessions.id, req.auth.sessionId));
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.post("/auth/password", async (req) => {
    const auth = requireAuth(req);
    const body = z.object({ current: z.string(), next: z.string() }).parse(req.body);
    if (!(await verifyPassword(body.current, auth.user.passwordHash))) throw new HttpError(400, "Current password is wrong.");
    const problem = passwordProblem(body.next);
    if (problem) throw new HttpError(400, problem);
    await db.transaction(async (tx) => {
      await tx.update(s.users).set({ passwordHash: await hashPassword(body.next), updatedAt: new Date() }).where(eq(s.users.id, auth.user.id));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "auth.password_changed", subjectType: "user", subjectId: auth.user.id, ipAddress: req.ip });
    });
    return { ok: true };
  });

  app.get("/me", async (req) => {
    const auth = requireAuth(req);
    const [property] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return {
      user: { id: auth.user.id, email: auth.user.email, displayName: auth.user.displayName },
      role: auth.roleName,
      permissions: [...auth.permissions].sort(),
      property: { id: property!.id, code: property!.code, name: property!.name, timezone: property!.timezone },
      businessDate: await businessDate(ctx, auth.propertyId, property!.timezone),
    };
  });
};

/** Current business date; starts as "today" in the hotel's timezone. */
export async function businessDate(ctx: Ctx, propertyId: string, timezone: string) {
  const [row] = await ctx.db.select().from(s.businessDates).where(eq(s.businessDates.propertyId, propertyId));
  if (row) return row.currentDate;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
  await ctx.db.insert(s.businessDates).values({ propertyId, currentDate: today }).onConflictDoNothing();
  return today;
}
