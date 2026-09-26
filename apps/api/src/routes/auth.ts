import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createChallenge, finishChallenge, newRecoveryCodes, newTotpSecret, normalizeRecovery, otpauthUrl, useChallenge, verifyTotp } from "../mfa.js";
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
    // Two-factor: password is right, but no session until the code is checked.
    if (user.mfaEnabled) return { mfaRequired: true, challenge: createChallenge(user.id) };
    await finishLogin(user.id, req, reply);
    return { ok: true };
  });

  async function finishLogin(userId: string, req: FastifyRequest, reply: FastifyReply) {
    await db.update(s.users).set({ lastLoginAt: new Date() }).where(eq(s.users.id, userId));
    await writeAudit(db, { propertyId: null, actorUserId: userId, action: "auth.login", subjectType: "user", subjectId: userId, ipAddress: req.ip });
    reply.setCookie(SESSION_COOKIE, await createSession(db, userId, req), cookieOpts);
  }

  /** Step 2 of sign-in: authenticator code or a one-time recovery code. */
  app.post("/auth/mfa/verify", async (req, reply) => {
    const b = z.object({ challenge: z.string(), code: z.string().trim().max(20) }).parse(req.body);
    const userId = useChallenge(b.challenge);
    if (!userId) throw new HttpError(401, "Sign-in timed out or too many tries. Start again.");
    const [user] = await db.select().from(s.users).where(eq(s.users.id, userId));
    if (!user?.isActive || !user.mfaEnabled || !user.mfaTotpSecretEnc) throw new HttpError(401, "Start again.");

    const ok = await db.transaction(async (tx) => {
      const [u] = await tx.select().from(s.users).where(eq(s.users.id, userId)).for("update");
      const step = verifyTotp(ctx.secrets.open(u!.mfaTotpSecretEnc!), b.code, u!.mfaLastStep ?? null);
      if (step != null) {
        await tx.update(s.users).set({ mfaLastStep: step }).where(eq(s.users.id, userId));
        return "code";
      }
      const hash = sha256(normalizeRecovery(b.code));
      const [rc] = await tx.select().from(s.mfaRecoveryCodes).where(and(eq(s.mfaRecoveryCodes.userId, userId), eq(s.mfaRecoveryCodes.codeHash, hash), isNull(s.mfaRecoveryCodes.usedAt)));
      if (rc) {
        await tx.update(s.mfaRecoveryCodes).set({ usedAt: new Date() }).where(eq(s.mfaRecoveryCodes.id, rc.id));
        return "recovery";
      }
      return null;
    });
    if (!ok) {
      await writeAudit(db, { propertyId: null, actorUserId: userId, action: "auth.mfa_failed", subjectType: "user", subjectId: userId, ipAddress: req.ip });
      throw new HttpError(401, "That code isn't right. Check the time on your phone and try the newest code.");
    }
    finishChallenge(b.challenge);
    if (ok === "recovery") await writeAudit(db, { propertyId: null, actorUserId: userId, action: "auth.mfa_recovery_used", subjectType: "user", subjectId: userId, ipAddress: req.ip });
    await finishLogin(userId, req, reply);
    const [left] = await db.select({ n: sql<number>`count(*)::int` }).from(s.mfaRecoveryCodes).where(and(eq(s.mfaRecoveryCodes.userId, userId), isNull(s.mfaRecoveryCodes.usedAt)));
    return { ok: true, usedRecoveryCode: ok === "recovery", recoveryCodesLeft: left?.n ?? 0 };
  });

  /** Start setup: a new secret to scan. Not active until a code is confirmed. */
  app.post("/auth/mfa/setup", async (req) => {
    const auth = requireAuth(req);
    const secret = newTotpSecret();
    await db.update(s.users).set({ mfaPendingSecretEnc: ctx.secrets.seal(secret) }).where(eq(s.users.id, auth.user.id));
    const [p] = await db.select({ name: s.properties.name }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return { secret, otpauthUrl: otpauthUrl(secret, auth.user.email, `OnePMS ${p?.name ?? ""}`.trim()) };
  });

  /** Confirm setup with the first code; returns 10 recovery codes (shown once). */
  app.post("/auth/mfa/enable", async (req) => {
    const auth = requireAuth(req);
    const { code } = z.object({ code: z.string().trim() }).parse(req.body);
    return db.transaction(async (tx) => {
      const [u] = await tx.select().from(s.users).where(eq(s.users.id, auth.user.id)).for("update");
      if (!u?.mfaPendingSecretEnc) throw new HttpError(400, "Start setup first");
      const secret = ctx.secrets.open(u.mfaPendingSecretEnc);
      const step = verifyTotp(secret, code, null);
      if (step == null) throw new HttpError(400, "That code isn't right. Scan again or check the time on your phone.");
      await tx.update(s.users).set({ mfaEnabled: true, mfaTotpSecretEnc: u.mfaPendingSecretEnc, mfaPendingSecretEnc: null, mfaLastStep: step, updatedAt: new Date() }).where(eq(s.users.id, u.id));
      await tx.delete(s.mfaRecoveryCodes).where(eq(s.mfaRecoveryCodes.userId, u.id));
      const codes = newRecoveryCodes();
      await tx.insert(s.mfaRecoveryCodes).values(codes.map((c) => ({ userId: u.id, codeHash: sha256(normalizeRecovery(c)) })));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: u.id, action: "mfa.enabled", subjectType: "user", subjectId: u.id, ipAddress: req.ip });
      return { ok: true, recoveryCodes: codes };
    });
  });

  app.post("/auth/mfa/disable", async (req) => {
    const auth = requireAuth(req);
    const { password } = z.object({ password: z.string() }).parse(req.body);
    const [p] = await db.select({ required: s.properties.mfaRequired }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    if (p?.required) throw new HttpError(409, "The hotel requires two-factor sign-in, so it can't be turned off.");
    if (!(await verifyPassword(password, auth.user.passwordHash))) throw new HttpError(400, "Password is wrong.");
    await db.transaction(async (tx) => {
      await tx.update(s.users).set({ mfaEnabled: false, mfaTotpSecretEnc: null, mfaPendingSecretEnc: null, mfaLastStep: null }).where(eq(s.users.id, auth.user.id));
      await tx.delete(s.mfaRecoveryCodes).where(eq(s.mfaRecoveryCodes.userId, auth.user.id));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "mfa.disabled", subjectType: "user", subjectId: auth.user.id, ipAddress: req.ip });
    });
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
      property: { id: property!.id, code: property!.code, name: property!.name, timezone: property!.timezone, mfaRequired: property!.mfaRequired },
      mfaEnabled: auth.user.mfaEnabled,
      mfaSetupRequired: auth.mfaSetupRequired,
      recoveryCodesLeft: auth.user.mfaEnabled
        ? Number((await db.select({ n: sql<number>`count(*)::int` }).from(s.mfaRecoveryCodes).where(and(eq(s.mfaRecoveryCodes.userId, auth.user.id), isNull(s.mfaRecoveryCodes.usedAt))))[0]?.n ?? 0)
        : 0,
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
