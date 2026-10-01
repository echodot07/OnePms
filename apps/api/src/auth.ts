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

/**
 * Leaked-password check (Have I Been Pwned, k-anonymity): only the first 5
 * characters of the password's SHA-1 leave the server, and the answer lists
 * every leaked password starting with them; the match is done here. If the
 * service can't be reached the password is allowed (never blocks sign-up).
 * Tests swap in their own checker with setLeakCheck.
 */
export type LeakCheck = (password: string) => Promise<boolean>;
export const pwnedPasswordsCheck: LeakCheck = async (pw) => {
  const sha1 = createHash("sha1").update(pw, "utf8").digest("hex").toUpperCase();
  try {
    const res = await fetch(`https://api.pwnedpasswords.com/range/${sha1.slice(0, 5)}`, { headers: { "Add-Padding": "true", "user-agent": "OnePMS" }, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    const rest = sha1.slice(5);
    return (await res.text()).split(/\r?\n/).some((line) => { const [h, n] = line.split(":"); return h === rest && Number(n) > 0; });
  } catch {
    return false;
  }
};
let leakCheck: LeakCheck = pwnedPasswordsCheck;
export const setLeakCheck = (c: LeakCheck) => { leakCheck = c; };

/** Rules for a new password: 12–200 characters, not the email, not one repeated character, and not in a known data leak. */
export async function passwordProblem(pw: string, email?: string | null) {
  if (pw.length < 12) return "Password must be at least 12 characters";
  if (pw.length > 200) return "Password must be 200 characters or fewer";
  if (/^(.)\1+$/.test(pw)) return "Password can't be one character repeated";
  const local = (email ?? "").split("@")[0]!.toLowerCase();
  const low = pw.toLowerCase();
  // The whole email, just the name before @, or a long name (6+ letters) inside the password.
  if (email && (low.includes(email.toLowerCase()) || low === local || (local.length >= 6 && low.includes(local)))) return "Password can't contain your email address";
  if (await leakCheck(pw)) return "That password has appeared in a known data leak, so attackers try it first. Choose a different one (a short sentence works well).";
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

/** Super Admin sign-ins end after an hour without activity (they can change every hotel). */
export const SUPER_ADMIN_IDLE_MINUTES = 60;

/**
 * Idle sign-out. The browser sends x-onepms-idle-ms (time since the person
 * last typed, clicked or touched), so background refreshes (bell, dashboard)
 * don't keep a forgotten front-desk PC signed in. Requests without the header
 * (scripts, phones' capture pages) count as activity. 0 minutes = off.
 */
async function stillActive(db: Db, req: FastifyRequest, session: typeof s.sessions.$inferSelect, idleMinutes: number) {
  const now = Date.now();
  const last = session.lastSeenAt?.getTime() ?? session.createdAt.getTime();
  if (idleMinutes > 0 && now - last > idleMinutes * 60_000) {
    await db.update(s.sessions).set({ revokedAt: new Date() }).where(and(eq(s.sessions.id, session.id), isNull(s.sessions.revokedAt)));
    return false;
  }
  const idleMs = Math.min(Math.max(Number(req.headers["x-onepms-idle-ms"]) || 0, 0), 24 * 3600_000);
  const seen = now - idleMs;
  // Write at most once a minute.
  if (seen - last > 60_000) await db.update(s.sessions).set({ lastSeenAt: new Date(seen) }).where(eq(s.sessions.id, session.id));
  return true;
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
    if (!(await stillActive(db, req, row.session, SUPER_ADMIN_IDLE_MINUTES))) return;
    return { sessionId: row.session.id, user: row.user, propertyId: "", roleName: "Super Admin", permissions: new Set<string>(), mfaSetupRequired: false, superAdmin: true };
  }

  const [m] = await db
    .select({ propertyId: s.memberships.propertyId, roleId: s.roles.id, roleName: s.roles.name, mfaRequired: s.properties.mfaRequired, idleMinutes: s.properties.idleSignOutMinutes })
    .from(s.memberships)
    .innerJoin(s.roles, eq(s.roles.id, s.memberships.roleId))
    .innerJoin(s.properties, eq(s.properties.id, s.memberships.propertyId))
    .innerJoin(s.organizations, eq(s.organizations.id, s.properties.organizationId))
    // A suspended hotel account can't be used, whatever sessions exist.
    .where(and(eq(s.memberships.userId, row.user.id), eq(s.memberships.isActive, true), eq(s.organizations.status, "active")));
  if (!m) return;
  if (!(await stillActive(db, req, row.session, m.idleMinutes))) return;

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

/**
 * Lockout after failed sign-ins (15 minutes):
 * - 5 for the same email from the same address,
 * - 20 for the same email from any address (password guessing spread over many machines),
 * - 30 from the same address for any emails (one machine trying many accounts).
 * Keys look like "email|ip"; the per-email and per-address counts are kept alongside.
 */
const failures = new Map<string, { count: number; until: number }>();
const LIMITS: [prefix: string, max: number][] = [["", 5], ["user:", 20], ["ip:", 30]];
const parts = (key: string) => { const i = key.lastIndexOf("|"); return i < 0 ? [key] : [key, `user:${key.slice(0, i)}`, `ip:${key.slice(i + 1)}`]; };
export function checkLockout(key: string) {
  const now = Date.now();
  for (const k of parts(key)) {
    const f = failures.get(k);
    const max = LIMITS.find(([p]) => p && k.startsWith(p))?.[1] ?? 5;
    if (f && f.count >= max && f.until > now) throw new HttpError(429, "Too many failed attempts. Try again in 15 minutes.");
  }
}
export function recordFailure(key: string) {
  const now = Date.now();
  for (const k of parts(key)) {
    const f = failures.get(k);
    const fresh = !f || f.until < now;
    failures.set(k, { count: fresh ? 1 : f.count + 1, until: now + 15 * 60_000 });
  }
  if (failures.size > 20_000) for (const [k, v] of failures) if (v.until < now) failures.delete(k);
}
export function clearFailures(key: string) {
  failures.delete(key); // a correct password clears this email+address only; account-wide counts still age out
}
