/**
 * SHR Generic HTNG connection settings and environment rules.
 *
 *   DISABLED   nothing is sent or accepted; changes wait in the outbox.
 *   MOCK       fake SHR inside OnePMS only. No network call leaves OnePMS.
 *   SHADOW     inbound messages are checked and mapped but not saved as
 *              reservations; outbound messages are built and logged, not sent.
 *   UAT        SHR's test environment. Known production hosts are refused.
 *   PRODUCTION live. Only after the Owner activates it (typed confirmation).
 *
 * The hotel's current PMS stays connected to SHR until SHR approves the cutover;
 * nothing here changes the current PMS / SHR production setup.
 */
import { and, eq } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { writeAudit } from "../../audit.js";
import type { AuthMode } from "./security.js";

export const INTEGRATION = "shr_htng";
export const ENVIRONMENTS = ["disabled", "mock", "shadow", "uat", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/** The fake SHR endpoint used in MOCK mode (handled inside OnePMS, never on the network). */
export const MOCK_ENDPOINT = "mock://shr-windsurfer/htng";

/**
 * Production hosts that UAT and MOCK must never reach.
 * TODO(SHR-DOCS): verify SHR's production hostnames; add them here or via
 * SHR_PRODUCTION_HOSTS (comma separated). The saved production endpoint's
 * host is always included.
 */
export const KNOWN_PRODUCTION_HOSTS: string[] = [];

export type Connection = typeof s.integrationConnections.$inferSelect;

export class ProductionBlocked extends Error {
  constructor(message = "Production SHR access is blocked while Mock Mode is enabled.") { super(message); }
}

export async function loadConnection(db: Db, propertyId: string): Promise<Connection | null> {
  const [row] = await db.select().from(s.integrationConnections)
    .where(and(eq(s.integrationConnections.propertyId, propertyId), eq(s.integrationConnections.integration, INTEGRATION)));
  return row ?? null;
}

/** The connection row, created (disabled) the first time it's needed. Hotel/chain codes start from Hotel information. */
export async function ensureConnection(db: Db, propertyId: string): Promise<Connection> {
  const found = await loadConnection(db, propertyId);
  if (found) return found;
  const [p] = await db.select().from(s.properties).where(eq(s.properties.id, propertyId));
  await db.insert(s.integrationConnections).values({
    propertyId, integration: INTEGRATION, hotelCode: p?.shrHotelCode ?? p?.code ?? null, chainCode: p?.shrChainCode ?? null,
  }).onConflictDoNothing();
  return (await loadConnection(db, propertyId))!;
}

/** Hosts refused outside PRODUCTION. */
export function productionHosts(conn?: Pick<Connection, "environment" | "endpoint"> | null) {
  const extra = (process.env.SHR_PRODUCTION_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return [...new Set([...KNOWN_PRODUCTION_HOSTS, ...extra, ...(conn?.environment === "production" && conn.endpoint ? [hostOf(conn.endpoint)] : [])].filter(Boolean))] as string[];
}

export const hostOf = (url: string) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };

/**
 * Server-side guard before any outbound call. MOCK may only reach the
 * in-process fake SHR; UAT may not reach a production host; SHADOW and
 * DISABLED never send. Throws ProductionBlocked (callers log a security event).
 */
export function assertEndpointAllowed(env: Environment, url: string, prodHosts: string[] = productionHosts()) {
  if (env === "mock") {
    if (url !== MOCK_ENDPOINT) throw new ProductionBlocked();
    return;
  }
  if (env === "disabled" || env === "shadow") throw new ProductionBlocked(`Nothing is sent to SHR in ${env.toUpperCase()} mode.`);
  let u: URL;
  try { u = new URL(url); } catch { throw new ProductionBlocked("The SHR endpoint isn't a valid URL."); }
  if (u.protocol !== "https:") throw new ProductionBlocked("The SHR endpoint must use HTTPS.");
  if (env === "uat" && prodHosts.includes(u.hostname.toLowerCase())) throw new ProductionBlocked("That is a production SHR host. UAT can't send to production.");
}

/** Logs a blocked attempt in the change history (security event). */
export async function logSecurityEvent(db: Db, propertyId: string, action: string, detail: Record<string, unknown>) {
  await writeAudit(db, { propertyId, actorUserId: null, actorSystem: "shr_htng", action: `integration.security.${action}`, subjectType: "integration", subjectId: INTEGRATION, after: detail });
}

/** What the browser may see: never passwords, only whether they're saved. */
export function publicConnection(c: Connection) {
  const { passwordEnc, inboundPasswordEnc, ...rest } = c;
  return { ...rest, passwordSaved: !!passwordEnc, inboundPasswordSaved: !!inboundPasswordEnc };
}

export interface Secrets { seal(v: string): string; open(v: string): string }

/** Decrypted credentials for sending (never logged, never returned to the browser). */
/** UAT/production can only send once SHR's endpoint, username and password are saved. */
export function outboundReady(c: Connection) {
  return !!(c.endpoint && c.username && c.passwordEnc);
}
export function outboundCredentials(c: Connection, secrets: Secrets) {
  return { mode: c.authMode as AuthMode, username: c.username ?? "", password: c.passwordEnc ? secrets.open(c.passwordEnc) : "" };
}
export function inboundCredentials(c: Connection, secrets: Secrets) {
  return { mode: c.authMode as AuthMode, username: c.inboundUsername, password: c.inboundPasswordEnc ? secrets.open(c.inboundPasswordEnc) : null };
}
