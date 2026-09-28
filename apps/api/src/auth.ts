import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, gt, isNull } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const SESSION_COOKIE = "onepms_session";
export const SESSION_HOURS = 12;

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string | null) {
  if (!stored) return false;
  const [algo, N, r, p, salt, hash] = stored.split("$");
  if (algo !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scryptAsync(password, Buffer.from(salt, "base64"), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return timingSafeEqual(actual, expected);
}

export const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

export function passwordProblem(pw: string) {
  if (pw.length < 12) return "Password must be at least 12 characters";
  return null;
}

export async function createSession(db: Db, userId: string, req: FastifyRequest) {
  const token = randomBytes(32).toString("base64url");
  await db.insert(s.sessions).values({
    userId,
    tokenHash: sha256(token),
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
    expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000),
  });
  return token;
}

export interface AuthContext {
  sessionId: string;
  user: typeof s.users.$inferSelect;
  propertyId: string;
  roleName: string;
  permissions: Set<string>;
  /** Hotel requires two-factor and this user hasn't set it up yet. */
  mfaSetupRequired: boolean;
  /** OnePMS platform operator (no hotel). Hotel routes refuse this session; /platform routes need it. */
  superAdmin?: boolean;
  /** Set when an interface acts (e.g. { source: "SHR", messageId }); added to reservation events and the change history. */
  origin?: Record<string, unknown>;
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext | undefined;
  }
}

/** Loads the signed-in user (if any) from the session cookie. */
export async function loadAuth(db: Db, req: FastifyRequest): Promise<AuthContext | undefined> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return;
  const [row] = await db
    .select({ session: s.sessions, user: s.users })
    .from(s.sessions)
    .innerJoin(s.users, eq(s.users.id, s.sessions.userId))
    .where(and(eq(s.sessions.tokenHash, sha256(token)), isNull(s.sessions.revokedAt), gt(s.sessions.expiresAt, new Date())));
  if (!row || !row.user.isActive) return;
  if (row.user.isSuperAdmin) {
    return { sessionId: row.session.id, user: row.user, propertyId: "", roleName: "Super Admin", permissions: new Set<string>(), mfaSetupRequired: false, superAdmin: true };
  }

  const [m] = await db
    .select({ propertyId: s.memberships.propertyId, roleId: s.roles.id, roleName: s.roles.name, mfaRequired: s.properties.mfaRequired })
    .from(s.memberships)
    .innerJoin(s.roles, eq(s.roles.id, s.memberships.roleId))
    .innerJoin(s.properties, eq(s.properties.id, s.memberships.propertyId))
    .innerJoin(s.organizations, eq(s.organizations.id, s.properties.organizationId))
    // A suspended hotel account can't be used, whatever sessions exist.
    .where(and(eq(s.memberships.userId, row.user.id), eq(s.memberships.isActive, true), eq(s.organizations.status, "active")));
  if (!m) return;

  const perms = await db
    .select({ code: s.rolePermissions.permissionCode })
    .from(s.rolePermissions)
    .where(eq(s.rolePermissions.roleId, m.roleId));

  return {
    sessionId: row.session.id,
    user: row.user,
    propertyId: m.propertyId,
    roleName: m.roleName,
    permissions: new Set(perms.map((p) => p.code)),
    mfaSetupRequired: m.mfaRequired && !row.user.mfaEnabled,
  };
}

export class HttpError extends Error {
  /** `details` are sent with the error (e.g. the do-not-rent matches to show). */
  constructor(public status: number, message: string, public details?: Record<string, unknown>) {
    super(message);
  }
}

/** The front-desk station this browser is set to (header x-onepms-station), if any. */
export function stationOf(req: FastifyRequest | undefined): string | null {
  const v = req?.headers["x-onepms-station"];
  return typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
}

/** A signed-in hotel user (Super Admin sessions can't open a hotel). */
export function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new HttpError(401, "Please sign in");
  if (req.auth.superAdmin) throw new HttpError(403, "Super Admin accounts manage OnePMS; they don't open a hotel.");
  return req.auth;
}
/** Any signed-in user, hotel staff or Super Admin (sign-out, password, /me). */
export function requireUser(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new HttpError(401, "Please sign in");
  return req.auth;
}
export function requireSuperAdmin(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new HttpError(401, "Please sign in");
  if (!req.auth.superAdmin) throw new HttpError(403, "Super Admin only");
  return req.auth;
}

/** Use as a route preHandler: { preHandler: can("settings.tax") } */
export const can = (code: string) => async (req: FastifyRequest, _reply: FastifyReply) => {
  const auth = requireAuth(req);
  if (!auth.permissions.has(code)) throw new HttpError(403, `You don't have permission for this (${code})`);
};

/** Simple lockout: 5 failed sign-ins per email+IP → 15 minute wait. */
const failures = new Map<string, { count: number; until: number }>();
export function checkLockout(key: string) {
  const f = failures.get(key);
  if (f && f.count >= 5 && f.until > Date.now()) {
    throw new HttpError(429, "Too many failed attempts. Try again in 15 minutes.");
  }
}
export function recordFailure(key: string) {
  const f = failures.get(key);
  const fresh = !f || f.until < Date.now();
  failures.set(key, { count: fresh ? 1 : f.count + 1, until: Date.now() + 15 * 60_000 });
}
export function clearFailures(key: string) {
  failures.delete(key);
}
