import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createChallenge, finishChallenge, newRecoveryCodes, newTotpSecret, normalizeRecovery, otpauthUrl, useChallenge, verifyTotp } from "../mfa.js";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import {
  HttpError, SESSION_COOKIE, SESSION_HOURS, checkLockout, clearFailures, createSession,
  hashPassword, passwordProblem, recordFailure, requireAuth, requireUser, verifyPassword, sha256,
} from "../auth.js";
import { checkLoginCode, dropLoginCode, hasLoginCode, maskEmail, sendLoginCode } from "../loginCode.js";
import { provisionHotel } from "@onepms/db";
import { normalizeAccessCode } from "./platform.js";
import { ensureChannelRatePlans } from "../domain/channels.js";
import { AUTO_SUSPEND } from "../domain/billing.js";
import { writeAudit } from "../audit.js";
import { randomInt, timingSafeEqual } from "node:crypto";
import { requireCaptcha } from "../captcha.js";
import { renderEmail } from "../emailTheme.js";

const Email = z.string().trim().toLowerCase().pipe(z.email());

export const authRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const cookieOpts = {
    path: "/", httpOnly: true, sameSite: "strict" as const, secure: ctx.secureCookies, maxAge: SESSION_HOURS * 3600,
  };

  const userCount = async () => Number((await db.select({ n: sql<number>`count(*)` }).from(s.users))[0]?.n ?? 0);

  const superAdminCount = async () => Number((await db.select({ n: sql<number>`count(*)` }).from(s.users).where(eq(s.users.isSuperAdmin, true)))[0]?.n ?? 0);
  /** Development only: the demo hotel still has no owner. */
  const hotelOwnerNeeded = async () => (await userCount()) === (await superAdminCount()) && (await db.select({ id: s.properties.id }).from(s.properties).where(eq(s.properties.code, "WELHAZ"))).length > 0;
  const setupDone = async () => { if (!(await hotelOwnerNeeded()) && (await superAdminCount()) > 0) ctx.setupCode = null; };

  app.get("/setup/status", async () => ({ needsSetup: await hotelOwnerNeeded(), needsSuperAdmin: (await superAdminCount()) === 0 && !!ctx.setupCode, hasUsers: (await userCount()) > 0 }));

  /** First run: the OnePMS Super Admin (hands out access codes, manages hotel accounts). Needs the code printed in the server log. */
  app.post("/setup/super-admin", async (req) => {
    const body = z.object({ code: z.string(), email: Email, displayName: z.string().trim().min(1).max(80), password: z.string() }).parse(req.body);
    if ((await superAdminCount()) > 0) throw new HttpError(409, "The Super Admin already exists.");
    const a = Buffer.from(sha256(body.code.trim().toUpperCase()));
    const b = Buffer.from(sha256(ctx.setupCode ?? "\0"));
    if (!ctx.setupCode || !timingSafeEqual(a, b)) throw new HttpError(403, "Setup code is wrong. Check the server log.");
    const problem = await passwordProblem(body.password, body.email);
    if (problem) throw new HttpError(400, problem);
    const [taken] = await db.select({ id: s.users.id }).from(s.users).where(eq(s.users.email, body.email));
    if (taken) throw new HttpError(409, "That email already has a hotel account. Use a different email for the Super Admin.");
    const [u] = await db.insert(s.users).values({ email: body.email, displayName: body.displayName, passwordHash: await hashPassword(body.password), isSuperAdmin: true }).returning();
    await writeAudit(db, { propertyId: null, actorUserId: u!.id, action: "platform.super_admin_created", subjectType: "user", subjectId: u!.id, after: { email: u!.email }, ipAddress: req.ip });
    await setupDone();
    return { ok: true, next: "sign_in" };
  });

  /**
   * A new hotel signs up with an access code from the Super Admin.
   * One hotel per account; the person signing up becomes its Owner.
   */
  const signupHits = new Map<string, number[]>();
  /** The code that proves the new Owner owns the email (sign-up step 1). Tied to email + access code. */
  const signupCodeMisses = new Map<string, number>();
  const signupChallenge = (email: string, accessCode: string) => `signup:${sha256(`${email}|${normalizeAccessCode(accessCode)}`)}`;
  app.post("/signup/email-code", async (req) => {
    const now = Date.now();
    const hits = (signupHits.get(req.ip) ?? []).filter((t) => now - t < 10 * 60_000);
    if (hits.length >= 10) throw new HttpError(429, "Too many tries. Wait 10 minutes.");
    hits.push(now); signupHits.set(req.ip, hits);
    const b = z.object({ accessCode: z.string().trim().min(8).max(40), email: Email, displayName: z.string().trim().min(1).max(80), captchaToken: z.string().max(4096).optional() }).parse(req.body);
    await requireCaptcha(ctx.captcha, b.captchaToken, req.ip);
    // Only someone with a valid access code can make OnePMS send email (no spamming strangers).
    const [code] = await db.select().from(s.accessCodes).where(eq(s.accessCodes.codeHash, sha256(normalizeAccessCode(b.accessCode))));
    if (!code || code.status !== "active" || (code.expiresAt && code.expiresAt < new Date())) throw new HttpError(403, "That access code isn't valid. Ask OnePMS for a new one.");
    if (code.email && code.email.toLowerCase() !== b.email) throw new HttpError(403, "That access code was issued for a different email address.");
    const [taken] = await db.select({ id: s.users.id }).from(s.users).where(eq(s.users.email, b.email));
    if (taken) throw new HttpError(409, "That email already has an account. Each account is one hotel; use a different email.");
    try { await sendLoginCode(signupChallenge(b.email, b.accessCode), b.email, b.displayName, { mailer: ctx.platformMailer, devPrint: ctx.devPrintCodes, log: (m) => req.log.warn(m) }, "signup"); }
    catch (e: any) { throw new HttpError(e?.status ?? 502, e?.message ?? "Couldn't send the email. Try again."); }
    signupCodeMisses.delete(signupChallenge(b.email, b.accessCode));
    return { ok: true, sentTo: maskEmail(b.email) };
  });

  app.post("/signup", async (req) => {
    const now = Date.now();
    const hits = (signupHits.get(req.ip) ?? []).filter((t) => now - t < 10 * 60_000);
    if (hits.length >= 10) throw new HttpError(429, "Too many tries. Wait 10 minutes.");
    hits.push(now); signupHits.set(req.ip, hits);
    const b = z.object({
      accessCode: z.string().trim().min(8).max(40), hotelName: z.string().trim().min(2).max(80), timezone: z.string().trim().min(3).max(60),
      city: z.string().trim().max(60).optional(), region: z.string().trim().max(40).optional(),
      displayName: z.string().trim().min(1).max(80), email: Email, password: z.string(),
      captchaToken: z.string().max(4096).optional(),
      acceptTerms: z.literal(true, "Please agree to the Terms of service and Privacy policy"),
      emailCode: z.string().trim().optional(),
    }).parse(req.body);
    await requireCaptcha(ctx.captcha, b.captchaToken, req.ip);
    try { new Intl.DateTimeFormat("en-US", { timeZone: b.timezone }); } catch { throw new HttpError(400, "Pick a valid time zone."); }
    const problem = await passwordProblem(b.password, b.email);
    if (problem) throw new HttpError(400, problem);
    const [code] = await db.select().from(s.accessCodes).where(eq(s.accessCodes.codeHash, sha256(normalizeAccessCode(b.accessCode))));
    const bad = () => new HttpError(403, "That access code isn't valid. Ask OnePMS for a new one.");
    if (!code || code.status !== "active") {
      await writeAudit(db, { propertyId: null, actorUserId: null, action: "platform.signup_refused", subjectType: "access_code", subjectId: code?.id ?? "unknown", after: { reason: code ? code.status : "unknown code", email: b.email }, ipAddress: req.ip });
      throw bad();
    }
    if (code.expiresAt && code.expiresAt < new Date()) throw new HttpError(403, "That access code has expired. Ask OnePMS for a new one.");
    if (code.email && code.email.toLowerCase() !== b.email) throw new HttpError(403, "That access code was issued for a different email address.");
    const [taken] = await db.select({ id: s.users.id }).from(s.users).where(eq(s.users.email, b.email));
    if (taken) throw new HttpError(409, "That email already has an account. Each account is one hotel; use a different email.");
    // Step 2: the 6-digit code emailed in step 1 proves the email is theirs (tests may switch emailed codes off).
    if (ctx.emailLoginCode) {
      const ch = signupChallenge(b.email, b.accessCode);
      if (!checkLoginCode(ch, b.emailCode ?? "")) {
        // 5 wrong codes and it stops working: guessing 1 in a million needs a new email each time.
        const n = (signupCodeMisses.get(ch) ?? 0) + 1;
        signupCodeMisses.set(ch, n);
        if (n >= 5) { dropLoginCode(ch); signupCodeMisses.delete(ch); }
        throw new HttpError(400, "Enter the 6-digit code we emailed you (it expires in 10 minutes). Press Send code to get a new one.");
      }
      signupCodeMisses.delete(ch);
    }
    // Claim the code first so two sign-ups can't use it at the same time.
    const [claimed] = await db.update(s.accessCodes).set({ status: "used", usedAt: new Date() }).where(and(eq(s.accessCodes.id, code.id), eq(s.accessCodes.status, "active"))).returning();
    if (!claimed) throw bad();
    const base = b.hotelName.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "HOTEL";
    const hotelCode = `${base}${String(Math.floor(Math.random() * 9000) + 1000)}`;
    const hotel = await provisionHotel(db, { name: b.hotelName, code: hotelCode, timezone: b.timezone, city: b.city ?? null, region: b.region ?? null, planPriceCents: code.planPriceCents ?? null, accessCodeId: code.id });
    await ensureChannelRatePlans(db, hotel.propertyId); // Expedia / Booking.com rates that follow the hotel's own
    const user = await db.transaction(async (tx) => {
      const [u] = await tx.insert(s.users).values({ email: b.email, displayName: b.displayName, passwordHash: await hashPassword(b.password) }).returning();
      await tx.insert(s.memberships).values({ userId: u!.id, propertyId: hotel.propertyId, roleId: hotel.ownerRoleId });
      await tx.update(s.accessCodes).set({ organizationId: hotel.organizationId }).where(eq(s.accessCodes.id, code.id));
      await writeAudit(tx, { propertyId: hotel.propertyId, actorUserId: u!.id, action: "platform.hotel_signed_up", subjectType: "organization", subjectId: hotel.organizationId, after: { hotelName: b.hotelName, email: b.email, accessCode: `…${code.codeHint}`, acceptedTermsAt: new Date().toISOString() }, ipAddress: req.ip });
      return u!;
    });
    return { ok: true, hotelCode, email: user.email, next: "sign_in" };
  });

  /** First run only: creates the Owner account. Needs the code printed in the server log. */
  app.post("/setup", async (req, reply) => {
    const body = z.object({
      code: z.string(), email: Email, displayName: z.string().trim().min(1), password: z.string(),
    }).parse(req.body);
    if (!(await hotelOwnerNeeded())) throw new HttpError(409, "Setup is already complete. New hotels sign up with an access code.");
    const a = Buffer.from(sha256(body.code.trim().toUpperCase()));
    const b = Buffer.from(sha256(ctx.setupCode ?? "\0"));
    if (!ctx.setupCode || !timingSafeEqual(a, b)) throw new HttpError(403, "Setup code is wrong. Check the server log.");
    const problem = await passwordProblem(body.password, body.email);
    if (problem) throw new HttpError(400, problem);

    const [property] = await db.select().from(s.properties).where(eq(s.properties.code, "WELHAZ"));
    const [ownerRole] = property ? await db.select().from(s.roles).where(and(eq(s.roles.name, "Owner"), eq(s.roles.organizationId, property.organizationId))) : [];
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
    await setupDone();
    reply.setCookie(SESSION_COOKIE, await createSession(db, user.id, req), cookieOpts);
    return { ok: true };
  });

  app.post("/auth/login", async (req, reply) => {
    const body = z.object({ email: Email, password: z.string(), captchaToken: z.string().max(4096).optional() }).parse(req.body);
    const key = `${body.email}|${req.ip}`;
    checkLockout(key);
    await requireCaptcha(ctx.captcha, body.captchaToken, req.ip);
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
    if (!user.isSuperAdmin) {
      const [acct] = await db.select({ status: s.organizations.status, reason: s.organizations.suspendReason }).from(s.memberships)
        .innerJoin(s.properties, eq(s.properties.id, s.memberships.propertyId)).innerJoin(s.organizations, eq(s.organizations.id, s.properties.organizationId))
        .where(and(eq(s.memberships.userId, user.id), eq(s.memberships.isActive, true)));
      if (!acct) throw new HttpError(403, "This account isn't linked to a hotel. Ask your hotel's Owner.");
      if (acct.status !== "active") throw new HttpError(403, (acct.reason ?? "").startsWith(AUTO_SUSPEND)
        ? "This hotel's OnePMS subscription has ended. Pay OnePMS using the details in the email we sent to your hotel's Owner; the account switches back on as soon as the payment is confirmed."
        : "This hotel's OnePMS account is suspended. Contact OnePMS support.");
    }
    // Two-factor: password is right, but no session until the code is checked.
    if (ctx.emailLoginCode) {
      const challenge = createChallenge(user.id);
      try { await sendLoginCode(challenge, user.email, user.displayName, { mailer: ctx.platformMailer, devPrint: ctx.devPrintCodes, log: (m) => req.log.warn(m) }); }
      catch (e: any) { finishChallenge(challenge); throw new HttpError(e.status ?? 502, e.status ? e.message : "The sign-in code email couldn't be sent. Try again in a minute."); }
      return { mfaRequired: true, method: "email", challenge, sentTo: maskEmail(user.email), authenticator: user.mfaEnabled };
    }
    if (user.mfaEnabled) return { mfaRequired: true, method: "authenticator", challenge: createChallenge(user.id) };
    await finishLogin(user.id, req, reply);
    return { ok: true };
  });

  /** A new email code for the same sign-in (30 s apart, a few times). */
  app.post("/auth/mfa/resend", async (req) => {
    const b = z.object({ challenge: z.string() }).parse(req.body);
    const userId = useChallenge(b.challenge);
    if (!userId || !ctx.emailLoginCode) throw new HttpError(401, "Sign-in timed out. Start again.");
    const [user] = await db.select().from(s.users).where(eq(s.users.id, userId));
    if (!user?.isActive) throw new HttpError(401, "Start again.");
    try { await sendLoginCode(b.challenge, user.email, user.displayName, { mailer: ctx.platformMailer, devPrint: ctx.devPrintCodes, log: (m) => req.log.warn(m) }); }
    catch (e: any) { throw new HttpError(e.status ?? 502, e.status ? e.message : "The email couldn't be sent. Try again in a minute."); }
    return { ok: true, sentTo: maskEmail(user.email) };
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
    const emailStep = ctx.emailLoginCode && hasLoginCode(b.challenge);
    if (!user?.isActive || (!emailStep && (!user.mfaEnabled || !user.mfaTotpSecretEnc))) throw new HttpError(401, "Start again.");

    const ok = emailStep && checkLoginCode(b.challenge, b.code) ? "email" : !user.mfaEnabled || !user.mfaTotpSecretEnc ? null : await db.transaction(async (tx) => {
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
      throw new HttpError(401, emailStep ? "That code isn't right. Use the newest code from the email." : "That code isn't right. Check the time on your phone and try the newest code.");
    }
    finishChallenge(b.challenge);
    dropLoginCode(b.challenge);
    if (ok === "recovery") await writeAudit(db, { propertyId: null, actorUserId: userId, action: "auth.mfa_recovery_used", subjectType: "user", subjectId: userId, ipAddress: req.ip });
    await finishLogin(userId, req, reply);
    const [left] = await db.select({ n: sql<number>`count(*)::int` }).from(s.mfaRecoveryCodes).where(and(eq(s.mfaRecoveryCodes.userId, userId), isNull(s.mfaRecoveryCodes.usedAt)));
    return { ok: true, usedRecoveryCode: ok === "recovery", recoveryCodesLeft: left?.n ?? 0 };
  });

  /** Start setup: a new secret to scan. Not active until a code is confirmed. */
  app.post("/auth/mfa/setup", async (req) => {
    const auth = requireUser(req);
    const secret = newTotpSecret();
    await db.update(s.users).set({ mfaPendingSecretEnc: ctx.secrets.seal(secret) }).where(eq(s.users.id, auth.user.id));
    const [p] = await db.select({ name: s.properties.name }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return { secret, otpauthUrl: otpauthUrl(secret, auth.user.email, `OnePMS ${p?.name ?? ""}`.trim()) };
  });

  /** Confirm setup with the first code; returns 10 recovery codes (shown once). */
  app.post("/auth/mfa/enable", async (req) => {
    const auth = requireUser(req);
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
      await writeAudit(tx, { propertyId: auth.propertyId || null, actorUserId: u.id, action: "mfa.enabled", subjectType: "user", subjectId: u.id, ipAddress: req.ip });
      return { ok: true, recoveryCodes: codes };
    });
  });

  app.post("/auth/mfa/disable", async (req) => {
    const auth = requireUser(req);
    const { password } = z.object({ password: z.string() }).parse(req.body);
    const [p] = !auth.propertyId ? [] : await db.select({ required: s.properties.mfaRequired }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    if (p?.required) throw new HttpError(409, "The hotel requires two-factor sign-in, so it can't be turned off.");
    if (!(await verifyPassword(password, auth.user.passwordHash))) throw new HttpError(400, "Password is wrong.");
    await db.transaction(async (tx) => {
      await tx.update(s.users).set({ mfaEnabled: false, mfaTotpSecretEnc: null, mfaPendingSecretEnc: null, mfaLastStep: null }).where(eq(s.users.id, auth.user.id));
      await tx.delete(s.mfaRecoveryCodes).where(eq(s.mfaRecoveryCodes.userId, auth.user.id));
      await writeAudit(tx, { propertyId: auth.propertyId || null, actorUserId: auth.user.id, action: "mfa.disabled", subjectType: "user", subjectId: auth.user.id, ipAddress: req.ip });
    });
    return { ok: true };
  });

  app.post("/auth/logout", async (req, reply) => {
    if (req.auth) await db.update(s.sessions).set({ revokedAt: new Date() }).where(eq(s.sessions.id, req.auth.sessionId));
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.post("/auth/password", async (req) => {
    const auth = requireUser(req);
    const body = z.object({ current: z.string(), next: z.string() }).parse(req.body);
    if (!(await verifyPassword(body.current, auth.user.passwordHash))) throw new HttpError(400, "Current password is wrong.");
    const problem = await passwordProblem(body.next, auth.user.email);
    if (problem) throw new HttpError(400, problem);
    await db.transaction(async (tx) => {
      if (await verifyPassword(body.next, auth.user.passwordHash)) throw new HttpError(400, "Choose a password different from the current one.");
      await tx.update(s.users).set({ passwordHash: await hashPassword(body.next), mustChangePassword: false, updatedAt: new Date() }).where(eq(s.users.id, auth.user.id));
      // Other devices signed in with the old password are signed out.
      await tx.update(s.sessions).set({ revokedAt: new Date() }).where(and(eq(s.sessions.userId, auth.user.id), isNull(s.sessions.revokedAt), sql`${s.sessions.id} <> ${auth.sessionId}`));
      await writeAudit(tx, { propertyId: auth.propertyId || null, actorUserId: auth.user.id, action: "auth.password_changed", subjectType: "user", subjectId: auth.user.id, ipAddress: req.ip });
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- Forgot password
  /**
   * Step 1: a 6-digit code is emailed (30 minutes, one use, 5 tries). The
   * answer is the same whether or not the email has an account, so nobody can
   * find out who uses OnePMS. At most 3 codes per email per hour.
   */
  const resetHits = new Map<string, number[]>();
  const resetLimit = (key: string, max: number) => {
    const now = Date.now();
    const list = (resetHits.get(key) ?? []).filter((x) => now - x < 3600_000);
    if (list.length >= max) return false;
    list.push(now); resetHits.set(key, list);
    return true;
  };
  app.post("/auth/password-reset/request", async (req) => {
    const b = z.object({ email: Email, captchaToken: z.string().max(4096).optional() }).parse(req.body);
    await requireCaptcha(ctx.captcha, b.captchaToken, req.ip);
    if (!resetLimit(`ip:${req.ip}`, 10)) throw new HttpError(429, "Too many tries. Wait an hour and try again.");
    const answer = { ok: true, message: "If that email has a OnePMS account, a 6-digit code is on its way. It expires in 30 minutes." };
    if (!resetLimit(`email:${b.email}`, 3)) return answer;
    const [user] = await db.select().from(s.users).where(eq(s.users.email, b.email));
    if (!user?.isActive || !user.passwordHash) return answer;
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await db.transaction(async (tx) => {
      // Only the newest code works.
      await tx.update(s.passwordResets).set({ usedAt: new Date() }).where(and(eq(s.passwordResets.userId, user.id), isNull(s.passwordResets.usedAt)));
      await tx.insert(s.passwordResets).values({ userId: user.id, tokenHash: sha256(`${user.id}:${code}`), expiresAt: new Date(Date.now() + 30 * 60_000), ipAddress: req.ip });
      await writeAudit(tx, { propertyId: null, actorUserId: user.id, action: "auth.password_reset_requested", subjectType: "user", subjectId: user.id, ipAddress: req.ip });
    });
    if (!ctx.platformMailer) {
      if (ctx.devPrintCodes) req.log.warn(`\n  [dev] OnePMS password reset code for ${user.email}: ${code}\n`);
      else req.log.error("password reset: no platform mail sender (RESEND_API_KEY) configured");
      return answer;
    }
    const body = renderEmail({
      preheader: `Your password reset code is ${code}. It expires in 30 minutes.`,
      badge: { text: "Password reset", tone: "blue" },
      title: "Reset your OnePMS password",
      html: [`Hi ${user.displayName.replace(/[&<>"]/g, "")}, enter this code on the OnePMS "Forgot password" screen, then choose a new password.`],
      hero: { label: "Your code", value: code, sub: "Expires in 30 minutes · works once", code: true },
      note: "<b>Didn't ask for this?</b> You can ignore this email: your password stays the same. OnePMS will never ask you for this code by phone or email.",
      footer: "OnePMS · Sign-in security",
    });
    try { await ctx.platformMailer.send({ to: [user.email], subject: `${code} is your OnePMS password reset code`, ...body }, `reset-${sha256(user.id + code).slice(0, 32)}`); }
    catch (e: any) { req.log.error({ err: e }, "password reset email failed"); }
    return answer;
  });

  /** Step 2: code + new password. Signs out every device; the next sign-in still needs the emailed sign-in code. */
  app.post("/auth/password-reset/confirm", async (req) => {
    const b = z.object({ email: Email, code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code"), password: z.string() }).parse(req.body);
    const problem = await passwordProblem(b.password, b.email);
    if (problem) throw new HttpError(400, problem);
    const bad = new HttpError(400, "That code is wrong or has expired. Ask for a new one.");
    const [user] = await db.select().from(s.users).where(eq(s.users.email, b.email));
    if (!user?.isActive) throw bad;
    const [reset] = await db.select().from(s.passwordResets)
      .where(and(eq(s.passwordResets.userId, user.id), isNull(s.passwordResets.usedAt), sql`${s.passwordResets.expiresAt} > now()`))
      .orderBy(sql`${s.passwordResets.createdAt} desc`).limit(1);
    if (!reset || reset.attempts >= 5) throw bad;
    const given = Buffer.from(sha256(`${user.id}:${b.code}`)), want = Buffer.from(reset.tokenHash);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      await db.update(s.passwordResets).set({ attempts: sql`${s.passwordResets.attempts} + 1` }).where(eq(s.passwordResets.id, reset.id));
      throw bad;
    }
    await db.transaction(async (tx) => {
      const [claimed] = await tx.update(s.passwordResets).set({ usedAt: new Date() }).where(and(eq(s.passwordResets.id, reset.id), isNull(s.passwordResets.usedAt))).returning();
      if (!claimed) throw bad;
      await tx.update(s.users).set({ passwordHash: await hashPassword(b.password), mustChangePassword: false, updatedAt: new Date() }).where(eq(s.users.id, user.id));
      await tx.update(s.sessions).set({ revokedAt: new Date() }).where(and(eq(s.sessions.userId, user.id), isNull(s.sessions.revokedAt)));
      await writeAudit(tx, { propertyId: null, actorUserId: user.id, action: "auth.password_reset", subjectType: "user", subjectId: user.id, ipAddress: req.ip });
    });
    clearFailures(`${b.email}|${req.ip}`);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Signed-in devices
  app.get("/auth/sessions", async (req) => {
    const auth = requireUser(req);
    const rows = await db.select({ id: s.sessions.id, ipAddress: s.sessions.ipAddress, userAgent: s.sessions.userAgent, createdAt: s.sessions.createdAt, lastSeenAt: s.sessions.lastSeenAt, expiresAt: s.sessions.expiresAt })
      .from(s.sessions).where(and(eq(s.sessions.userId, auth.user.id), isNull(s.sessions.revokedAt), sql`${s.sessions.expiresAt} > now()`))
      .orderBy(sql`${s.sessions.lastSeenAt} desc nulls last`);
    return rows.map((r) => ({ ...r, current: r.id === auth.sessionId }));
  });
  app.post("/auth/sessions/sign-out-others", async (req) => {
    const auth = requireUser(req);
    const done = await db.update(s.sessions).set({ revokedAt: new Date() })
      .where(and(eq(s.sessions.userId, auth.user.id), isNull(s.sessions.revokedAt), sql`${s.sessions.id} <> ${auth.sessionId}`)).returning({ id: s.sessions.id });
    await writeAudit(db, { propertyId: auth.propertyId || null, actorUserId: auth.user.id, action: "auth.signed_out_other_devices", subjectType: "user", subjectId: auth.user.id, after: { devices: done.length }, ipAddress: req.ip });
    return { ok: true, signedOut: done.length };
  });

  app.get("/me", async (req) => {
    const u = requireUser(req);
    if (u.superAdmin) return { superAdmin: true, user: { id: u.user.id, email: u.user.email, displayName: u.user.displayName }, mustChangePassword: u.user.mustChangePassword, permissions: [] };
    const auth = u;
    const [property] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return {
      user: { id: auth.user.id, email: auth.user.email, displayName: auth.user.displayName },
      role: auth.roleName,
      permissions: [...auth.permissions].sort(),
      property: { id: property!.id, code: property!.code, name: property!.name, timezone: property!.timezone, mfaRequired: property!.mfaRequired },
      mfaEnabled: auth.user.mfaEnabled,
      mfaSetupRequired: auth.mfaSetupRequired,
      mustChangePassword: auth.user.mustChangePassword,
      recoveryCodesLeft: auth.user.mfaEnabled
        ? Number((await db.select({ n: sql<number>`count(*)::int` }).from(s.mfaRecoveryCodes).where(and(eq(s.mfaRecoveryCodes.userId, auth.user.id), isNull(s.mfaRecoveryCodes.usedAt))))[0]?.n ?? 0)
        : 0,
      businessDate: await businessDate(ctx, auth.propertyId, property!.timezone),
      prefs: auth.user.uiPrefs ?? {},
    };
  });

  /** The person's own screen choices: which side-menu items to hide, and whether the menu is folded away. */
  app.put("/me/preferences", async (req) => {
    const u = requireUser(req);
    const b = z.object({
      navHidden: z.array(z.string().regex(/^[a-z]{2,20}$/)).max(40).optional(),
      navCollapsed: z.boolean().optional(),
    }).strict().parse(req.body);
    const prefs = { ...((u.user.uiPrefs ?? {}) as object), ...b };
    await db.update(s.users).set({ uiPrefs: prefs, updatedAt: new Date() }).where(eq(s.users.id, u.user.id));
    return { prefs };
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
