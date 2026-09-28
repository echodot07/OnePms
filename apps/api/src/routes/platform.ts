/**
 * OnePMS Super Admin (the platform operator, not a hotel):
 * - access codes: the only way a new hotel can sign up (shown once, stored hashed);
 *   revoking a used code suspends that hotel's account;
 * - hotel accounts: suspend / reactivate, plan price and billing status (flat monthly);
 * - billing: payments by cash / Cash App / Venmo / Zelle (reported by hotels or recorded here), renewal reminders;
 * - hotel users: reset password (temporary password, must change), sign out everywhere, disable / enable.
 * Every action is written to the change history.
 */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, hashPassword, requireSuperAdmin, sha256, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { imageHeaders } from "../domain/images.js";
import { PAY_METHODS, billingSettings, billingState, confirmPayment, rejectPayment, saveBillingSettings } from "../domain/billing.js";

const Id = z.object({ id: z.uuid() });
/** Payment rows go to the browser without the screenshot itself (it has its own address). */
const noProofBytes = ({ proofImage, ...p }: typeof s.platformPayments.$inferSelect) => ({ ...p, hasProof: !!proofImage });
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
/** Codes are typed by people: case, spaces and dashes don't matter. */
export const normalizeAccessCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");
const newAccessCode = () => { const b = randomBytes(16); const raw = [...b].map((x) => ALPHABET[x % ALPHABET.length]).join(""); return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`; };
const newTempPassword = () => { const b = randomBytes(12); return `Temp-${[...b].map((x) => ALPHABET[x % ALPHABET.length]).join("")}`; };

export const platformRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, subjectType: string, subjectId: string, after: object, propertyId: string | null = null) =>
    writeAudit(db, { propertyId, actorUserId: auth.user.id, action: `platform.${action}`, subjectType, subjectId, after, ipAddress: req.ip });

  const hotelOf = async (orgId: string) => {
    const [row] = await db.select({ org: s.organizations, prop: s.properties }).from(s.organizations).leftJoin(s.properties, eq(s.properties.organizationId, s.organizations.id)).where(eq(s.organizations.id, orgId));
    if (!row) throw new HttpError(404, "Hotel account not found");
    return row;
  };
  const revokeSessions = async (userIds: string[]) => {
    if (userIds.length) await db.update(s.sessions).set({ revokedAt: new Date() }).where(and(inArray(s.sessions.userId, userIds), isNull(s.sessions.revokedAt)));
  };
  const hotelUserIds = async (propertyId: string | null | undefined) =>
    propertyId ? (await db.select({ id: s.memberships.userId }).from(s.memberships).where(eq(s.memberships.propertyId, propertyId))).map((r) => r.id) : [];
  const suspend = async (auth: AuthContext, req: FastifyRequest, orgId: string, reason: string) => {
    const h = await hotelOf(orgId);
    await db.update(s.organizations).set({ status: "suspended", suspendedAt: new Date(), suspendReason: reason }).where(eq(s.organizations.id, orgId));
    await revokeSessions(await hotelUserIds(h.prop?.id));
    await audit(auth, req, "hotel_suspended", "organization", orgId, { reason }, h.prop?.id ?? null);
  };

  // ================================================================ Overview
  app.get("/platform/hotels", async (req) => {
    requireSuperAdmin(req);
    const rows = await db.select({
      id: s.organizations.id, name: s.organizations.name, status: s.organizations.status, suspendReason: s.organizations.suspendReason, planPriceCents: s.organizations.planPriceCents,
      billingStatus: s.organizations.billingStatus, paidThrough: s.organizations.paidThrough, createdAt: s.organizations.createdAt,
      propertyId: s.properties.id, code: s.properties.code, city: s.properties.city, region: s.properties.region, timezone: s.properties.timezone,
      users: sql<number>`(select count(*)::int from memberships m where m.property_id = ${s.properties.id})`,
      rooms: sql<number>`(select count(*)::int from rooms r where r.property_id = ${s.properties.id})`,
      lastLoginAt: sql<string | null>`(select max(u.last_login_at) from users u join memberships m on m.user_id = u.id where m.property_id = ${s.properties.id})`,
      owner: sql<string | null>`(select u.email from users u join memberships m on m.user_id = u.id join roles r on r.id = m.role_id where m.property_id = ${s.properties.id} and r.name = 'Owner' order by u.created_at limit 1)`,
    }).from(s.organizations).leftJoin(s.properties, eq(s.properties.organizationId, s.organizations.id)).orderBy(desc(s.organizations.createdAt));
    const monthly = rows.filter((r) => r.status === "active" && ["active", "past_due"].includes(r.billingStatus)).reduce((a, r) => a + Number(r.planPriceCents ?? 0), 0);
    return { hotels: rows, totals: { hotels: rows.length, active: rows.filter((r) => r.status === "active").length, suspended: rows.filter((r) => r.status === "suspended").length, monthlyCents: monthly } };
  });

  app.get("/platform/hotels/:id", async (req) => {
    requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const h = await hotelOf(id);
    const users = h.prop ? await db.select({ id: s.users.id, email: s.users.email, displayName: s.users.displayName, isActive: s.users.isActive, role: s.roles.name, lastLoginAt: s.users.lastLoginAt, mustChangePassword: s.users.mustChangePassword, mfaEnabled: s.users.mfaEnabled, createdAt: s.users.createdAt })
      .from(s.memberships).innerJoin(s.users, eq(s.users.id, s.memberships.userId)).innerJoin(s.roles, eq(s.roles.id, s.memberships.roleId)).where(eq(s.memberships.propertyId, h.prop.id)).orderBy(s.users.createdAt) : [];
    const [code] = h.org.accessCodeId ? await db.select({ label: s.accessCodes.label, codeHint: s.accessCodes.codeHint, status: s.accessCodes.status }).from(s.accessCodes).where(eq(s.accessCodes.id, h.org.accessCodeId)) : [];
    const history = h.prop ? await db.select().from(s.auditLog).where(and(eq(s.auditLog.propertyId, h.prop.id), sql`${s.auditLog.action} like 'platform.%'`)).orderBy(desc(s.auditLog.createdAt)).limit(50) : [];
    const payments = (await db.select().from(s.platformPayments).where(eq(s.platformPayments.organizationId, id)).orderBy(desc(s.platformPayments.createdAt)).limit(100)).map(noProofBytes);
    const b = await billingSettings(db);
    return { org: h.org, property: h.prop, users, accessCode: code ?? null, history, payments, billing: billingState(h.org, h.prop?.timezone ?? "America/Chicago", b.reminderDays) };
  });

  /** Plan price, billing status, paid-through date, notes, name. */
  app.put("/platform/hotels/:id", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      name: z.string().trim().min(2).max(80).optional(), planPriceCents: z.number().int().min(0).max(10_000_000).nullable().optional(),
      billingStatus: z.enum(["trial", "active", "past_due", "cancelled"]).optional(), paidThrough: z.iso.date().nullable().optional(), billingNotes: z.string().max(2000).nullable().optional(),
    }).strict().parse(req.body);
    const h = await hotelOf(id);
    await db.update(s.organizations).set(b).where(eq(s.organizations.id, id));
    if (b.name && h.prop) await db.update(s.properties).set({ name: b.name, updatedAt: new Date() }).where(eq(s.properties.id, h.prop.id));
    await audit(auth, req, "hotel_updated", "organization", id, b, h.prop?.id ?? null);
    return { ok: true };
  });
  app.post("/platform/hotels/:id/suspend", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(2).max(300) }).parse(req.body);
    await suspend(auth, req, id, reason);
    return { ok: true };
  });
  app.post("/platform/hotels/:id/reactivate", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const h = await hotelOf(id);
    await db.update(s.organizations).set({ status: "active", suspendedAt: null, suspendReason: null }).where(eq(s.organizations.id, id));
    await audit(auth, req, "hotel_reactivated", "organization", id, {}, h.prop?.id ?? null);
    return { ok: true };
  });

  // ================================================================ Billing (cash / Cash App / Venmo / Zelle)
  app.get("/platform/billing/settings", async (req) => {
    requireSuperAdmin(req);
    return billingSettings(db);
  });
  app.put("/platform/billing/settings", async (req) => {
    const auth = requireSuperAdmin(req);
    const t = (max: number) => z.string().trim().max(max).default("");
    const b = z.object({
      cashAppTag: t(60), venmoHandle: t(60), zelleContact: t(120), cashNote: t(200), otherNote: t(200),
      reminderDays: z.number().int().min(1).max(60).default(7),
      billingEmail: z.union([z.literal(""), z.email()]).default(""),
      suspendAfterDays: z.number().int().min(0).max(90).nullable().default(null),
    }).strict().parse(req.body);
    await saveBillingSettings(db, b);
    await audit(auth, req, "billing_settings_changed", "platform", "billing", b);
    return b;
  });

  /** Payments from all hotels; pending first. */
  app.get("/platform/payments", async (req) => {
    requireSuperAdmin(req);
    const { status } = z.object({ status: z.enum(["pending", "confirmed", "rejected", "all"]).default("all") }).parse(req.query);
    const rows = await db.select({ p: s.platformPayments, hotel: s.organizations.name, reportedBy: s.users.email }).from(s.platformPayments)
      .innerJoin(s.organizations, eq(s.organizations.id, s.platformPayments.organizationId)).leftJoin(s.users, eq(s.users.id, s.platformPayments.reportedBy))
      .where(status === "all" ? undefined : eq(s.platformPayments.status, status))
      .orderBy(sql`${s.platformPayments.status} = 'pending' desc`, desc(s.platformPayments.createdAt)).limit(300);
    return rows.map((r) => ({ ...noProofBytes(r.p), hotel: r.hotel, reportedBy: r.reportedBy }));
  });

  /** The screenshot a hotel sent with its payment. */
  app.get("/platform/payments/:id/proof", async (req, reply) => {
    requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const [p] = await db.select({ img: s.platformPayments.proofImage, type: s.platformPayments.proofContentType }).from(s.platformPayments).where(eq(s.platformPayments.id, id));
    if (!p?.img || !p.type) throw new HttpError(404, "No screenshot");
    return reply.headers(imageHeaders(p.type)).send(p.img);
  });

  /** Money received by the Super Admin directly: recorded and confirmed at once. */
  app.post("/platform/hotels/:id/payments", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      amountCents: z.number().int().min(1).max(10_000_000), method: z.enum(PAY_METHODS), months: z.number().int().min(1).max(24),
      reference: z.string().trim().max(120).nullable().default(null), note: z.string().trim().max(500).nullable().default(null),
    }).parse(req.body);
    await hotelOf(id);
    const [row] = await db.insert(s.platformPayments).values({ organizationId: id, ...b, reference: b.reference || null, note: b.note || null, status: "pending" }).returning();
    const r = await confirmPayment(db, row!.id, { userId: auth.user.id, ip: req.ip }, { mailer: ctx.platformMailer, log: req.log });
    return { ok: true, id: row!.id, ...r };
  });
  app.post("/platform/payments/:id/confirm", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    return { ok: true, ...(await confirmPayment(db, id, { userId: auth.user.id, ip: req.ip }, { mailer: ctx.platformMailer, log: req.log })) };
  });
  app.post("/platform/payments/:id/reject", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(2).max(300) }).parse(req.body);
    await rejectPayment(db, id, reason, { userId: auth.user.id, ip: req.ip }, { mailer: ctx.platformMailer, log: req.log });
    return { ok: true };
  });

  // ================================================================ Hotel users
  const hotelUser = async (userId: string) => {
    const [u] = await db.select({ user: s.users, propertyId: s.memberships.propertyId }).from(s.users).leftJoin(s.memberships, eq(s.memberships.userId, s.users.id)).where(eq(s.users.id, userId));
    if (!u) throw new HttpError(404, "User not found");
    if (u.user.isSuperAdmin) throw new HttpError(403, "Super Admin accounts can't be changed here");
    return u;
  };
  /** A temporary password, shown once. The user must choose a new one after signing in (with the email code). */
  app.post("/platform/users/:id/reset-password", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const u = await hotelUser(id);
    const temp = newTempPassword();
    await db.update(s.users).set({ passwordHash: await hashPassword(temp), mustChangePassword: true, updatedAt: new Date() }).where(eq(s.users.id, id));
    await revokeSessions([id]);
    await audit(auth, req, "user_password_reset", "user", id, { email: u.user.email }, u.propertyId);
    return { temporaryPassword: temp, shownOnce: true };
  });
  app.post("/platform/users/:id/sign-out", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const u = await hotelUser(id);
    await revokeSessions([id]);
    await audit(auth, req, "user_signed_out", "user", id, { email: u.user.email }, u.propertyId);
    return { ok: true };
  });
  app.post("/platform/users/:id/active", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    const u = await hotelUser(id);
    await db.update(s.users).set({ isActive: active, updatedAt: new Date() }).where(eq(s.users.id, id));
    if (!active) await revokeSessions([id]);
    await audit(auth, req, active ? "user_enabled" : "user_disabled", "user", id, { email: u.user.email }, u.propertyId);
    return { ok: true };
  });

  // ================================================================ Access codes
  app.get("/platform/access-codes", async (req) => {
    requireSuperAdmin(req);
    return db.select({ c: s.accessCodes, hotel: s.organizations.name, hotelStatus: s.organizations.status }).from(s.accessCodes).leftJoin(s.organizations, eq(s.organizations.id, s.accessCodes.organizationId))
      .orderBy(desc(s.accessCodes.createdAt)).limit(500)
      .then((rows) => rows.map(({ c: { codeHash: _h, ...c }, hotel, hotelStatus }) => ({ ...c, status: c.status === "active" && c.expiresAt && c.expiresAt < new Date() ? "expired" : c.status, hotel, hotelStatus })));
  });
  /** A new sign-up code. Shown once; only its hash is kept. */
  app.post("/platform/access-codes", async (req) => {
    const auth = requireSuperAdmin(req);
    const b = z.object({
      label: z.string().trim().min(2).max(80), email: z.string().trim().toLowerCase().pipe(z.email()).nullable().optional(),
      planPriceCents: z.number().int().min(0).max(10_000_000).nullable().optional(), expiresDays: z.number().int().min(1).max(365).default(14),
    }).parse(req.body);
    const code = newAccessCode();
    const [row] = await db.insert(s.accessCodes).values({
      codeHash: sha256(normalizeAccessCode(code)), codeHint: code.slice(-4), label: b.label, email: b.email ?? null, planPriceCents: b.planPriceCents ?? null,
      expiresAt: new Date(Date.now() + b.expiresDays * 86_400_000), createdBy: auth.user.id,
    }).returning();
    await audit(auth, req, "access_code_created", "access_code", row!.id, { label: b.label, email: b.email ?? null, hint: `…${row!.codeHint}`, expiresDays: b.expiresDays });
    return { id: row!.id, code, shownOnce: true, expiresAt: row!.expiresAt };
  });
  /** Unused: can't be used any more. Used: the hotel that signed up with it is suspended (unless told not to). */
  app.post("/platform/access-codes/:id/revoke", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ reason: z.string().trim().min(2).max(300), suspendAccount: z.boolean().default(true) }).parse(req.body);
    const [c] = await db.select().from(s.accessCodes).where(eq(s.accessCodes.id, id));
    if (!c) throw new HttpError(404, "Access code not found");
    if (c.status === "revoked") throw new HttpError(409, "Already revoked");
    await db.update(s.accessCodes).set({ status: "revoked", revokedAt: new Date(), revokedBy: auth.user.id, revokeReason: b.reason }).where(eq(s.accessCodes.id, id));
    await audit(auth, req, "access_code_revoked", "access_code", id, { reason: b.reason, wasUsed: !!c.organizationId, suspendAccount: b.suspendAccount });
    if (c.organizationId && b.suspendAccount) await suspend(auth, req, c.organizationId, `Access code revoked: ${b.reason}`);
    return { ok: true, suspended: !!(c.organizationId && b.suspendAccount) };
  });

  app.get("/platform/activity", async (req) => {
    requireSuperAdmin(req);
    return db.select({ a: s.auditLog, actor: s.users.email }).from(s.auditLog).leftJoin(s.users, eq(s.users.id, s.auditLog.actorUserId))
      .where(sql`${s.auditLog.action} like 'platform.%'`).orderBy(desc(s.auditLog.createdAt)).limit(200)
      .then((rows) => rows.map((r) => ({ ...r.a, actor: r.actor })));
  });
};
