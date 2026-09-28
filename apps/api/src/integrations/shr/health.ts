/**
 * SHR interface health for the status page, the top-bar CRS light and
 * manager notifications. TODO(SHR-DOCS): agree the "no communication"
 * window with SHR (24 hours assumed; SHR may send a heartbeat).
 */
import { and, desc, eq, gt, gte, inArray, isNull, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { outboundReady, type Connection } from "./config.js";

const DAY = 24 * 3600_000;

export async function shrHealth(db: Db, conn: Connection | null) {
  if (!conn || !conn.enabled || conn.environment === "disabled") {
    return { status: "off" as const, label: "Switched off", warnings: [] as { key: string; text: string; severity: "warning" | "critical" }[], backlog: 0, openErrors: 0, authFailures24h: 0, avgResponseMs: null as number | null, lastInboundAt: conn?.lastInboundAt ?? null, lastReservationAt: conn?.lastReservationAt ?? null, lastAriAt: conn?.lastAriAt ?? null, lastSuccessAt: conn?.lastSuccessAt ?? null, consecutiveFailures: conn?.consecutiveFailures ?? 0, endpointHealth: "unknown" as string };
  }
  const pid = conn.propertyId;
  // Only messages since the last "Reset SHR setup".
  const fresh = conn.historyFrom ? gte(s.crsMessages.createdAt, conn.historyFrom) : undefined;
  const real = conn.environment !== "mock";
  const [backlog] = await db.select({ n: sql<number>`count(*)::int`, oldest: sql<string | null>`min(${s.crsMessages.createdAt})` }).from(s.crsMessages)
    .where(and(eq(s.crsMessages.propertyId, pid), eq(s.crsMessages.direction, "outbound"), inArray(s.crsMessages.status, ["queued", "failed_retrying"]), eq(s.crsMessages.isTest, !real), fresh));
  // Mock test messages fail on purpose; they never count toward health.
  const realOnly = sql`exists (select 1 from crs_messages m where m.id = ${s.crsDeadLetters.crsMessageId} and not m.is_test)`;
  const [open] = await db.select({ n: sql<number>`count(*)::int` }).from(s.crsDeadLetters).where(and(eq(s.crsDeadLetters.propertyId, pid), isNull(s.crsDeadLetters.resolvedAt), realOnly));
  const [openMapping] = await db.select({ n: sql<number>`count(*)::int` }).from(s.crsDeadLetters).where(and(eq(s.crsDeadLetters.propertyId, pid), isNull(s.crsDeadLetters.resolvedAt), realOnly, inArray(s.crsDeadLetters.reason, ["unknown_room_code", "unknown_rate_code", "unknown_source", "unknown_guarantee", "unknown_room_mapping"])));
  const since = new Date(Date.now() - DAY);
  const [auth] = await db.select({ n: sql<number>`count(*)::int` }).from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, pid), eq(s.crsMessages.operation, "auth_failure"), eq(s.crsMessages.isTest, false), gt(s.crsMessages.createdAt, since), fresh));
  const [resFail] = await db.select({ n: sql<number>`count(*)::int` }).from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, pid), eq(s.crsMessages.direction, "inbound"), eq(s.crsMessages.status, "dead_letter"), eq(s.crsMessages.isTest, false),
    inArray(s.crsMessages.operation, ["create", "modify", "cancel"]), gt(s.crsMessages.createdAt, since), fresh));
  const recent = await db.select({ ms: s.crsDeliveryAttempts.durationMs, http: s.crsDeliveryAttempts.httpStatus, err: s.crsDeliveryAttempts.error }).from(s.crsDeliveryAttempts)
    .innerJoin(s.crsMessages, eq(s.crsMessages.id, s.crsDeliveryAttempts.crsMessageId))
    .where(and(eq(s.crsMessages.propertyId, pid), eq(s.crsMessages.direction, "outbound"), eq(s.crsMessages.isTest, !real), fresh)).orderBy(desc(s.crsDeliveryAttempts.createdAt)).limit(50);
  const timed = recent.filter((r) => r.ms != null);
  const avgResponseMs = timed.length ? Math.round(timed.reduce((a, r) => a + r.ms!, 0) / timed.length) : null;
  const last = recent[0];
  const setUp = !real || conn.environment === "shadow" || outboundReady(conn);
  const endpointHealth = !setUp ? "not set up" : !last ? "no calls yet" : last.http && last.http < 400 && !last.err ? "ok" : `failing (${last.http ? `HTTP ${last.http}` : last.err ?? "error"})`;

  const warnings: { key: string; text: string; severity: "warning" | "critical" }[] = [];
  if (!setUp) warnings.push({ key: "setup", text: `Waiting for SHR: enter the ${conn.environment.toUpperCase()} endpoint, username and password. Changes are kept in the queue until then.`, severity: "warning" });
  else if (real && conn.environment !== "shadow" && (!conn.lastInboundAt || conn.lastInboundAt.getTime() < Date.now() - DAY) && (!conn.lastSuccessAt || conn.lastSuccessAt.getTime() < Date.now() - DAY)) {
    warnings.push({ key: "silent", text: "No SHR communication in the last 24 hours", severity: "warning" });
  }
  const oldestMin = backlog?.oldest ? (Date.now() - new Date(backlog.oldest).getTime()) / 60_000 : 0;
  if (setUp && ((backlog?.n ?? 0) > 100 || oldestMin > 30)) warnings.push({ key: "backlog", text: `ARI backlog: ${backlog?.n ?? 0} update(s) waiting${oldestMin > 30 ? `, oldest ${Math.round(oldestMin)} min` : ""}`, severity: "warning" });
  if ((auth?.n ?? 0) > 0) warnings.push({ key: "auth", text: `${auth!.n} authentication failure(s) in 24 hours`, severity: "critical" });
  if ((resFail?.n ?? 0) > 0) warnings.push({ key: "reservation", text: `${resFail!.n} reservation(s) from SHR failed to import in 24 hours`, severity: "critical" });
  if ((openMapping?.n ?? 0) > 0) warnings.push({ key: "mapping", text: `${openMapping!.n} mapping error(s) to fix`, severity: "warning" });
  if (setUp && conn.consecutiveFailures >= 3) warnings.push({ key: "offline", text: `Interface offline: ${conn.consecutiveFailures} failed sends in a row`, severity: "critical" });

  const status = warnings.some((w) => w.severity === "critical") ? "critical" as const : warnings.length ? "warning" as const : conn.environment === "mock" ? "mock" as const : "ok" as const;
  return {
    status, label: conn.environment === "mock" ? "Mock mode (fake SHR)" : status === "ok" ? "Healthy" : status === "warning" ? "Needs attention" : "Problem",
    warnings, backlog: backlog?.n ?? 0, openErrors: open?.n ?? 0, authFailures24h: auth?.n ?? 0, avgResponseMs,
    lastInboundAt: conn.lastInboundAt, lastReservationAt: conn.lastReservationAt, lastAriAt: conn.lastAriAt, lastSuccessAt: conn.lastSuccessAt,
    consecutiveFailures: conn.consecutiveFailures, endpointHealth,
  };
}

const ALERT_TITLE: Record<string, string> = {
  setup: "Waiting for SHR's connection details", silent: "No SHR communication in 24 hours", backlog: "Updates waiting to send to SHR",
  auth: "SHR sign-in failures", reservation: "SHR reservations failed to import", mapping: "SHR mapping errors to fix", offline: "SHR interface offline",
};

/**
 * Manager notifications for health warnings: one unread alert per kind of
 * problem (the text updates in place), and alerts for problems that have
 * cleared are marked read automatically.
 */
export async function notifyHealth(db: Db, conn: Connection) {
  const mine = and(eq(s.notifications.propertyId, conn.propertyId), sql`${s.notifications.title} like ${`SHR interface: %`}`, isNull(s.notifications.readAt));
  const active = !conn.enabled || conn.environment === "disabled" || conn.environment === "mock" ? [] : (await shrHealth(db, conn)).warnings;
  const titles = active.map((w) => `SHR interface: ${ALERT_TITLE[w.key] ?? w.text}`);
  const open = await db.select({ id: s.notifications.id, title: s.notifications.title, body: s.notifications.body }).from(s.notifications).where(mine);
  const stale = open.filter((n) => !titles.includes(n.title)).map((n) => n.id);
  if (stale.length) await db.update(s.notifications).set({ readAt: new Date() }).where(inArray(s.notifications.id, stale));
  for (const [i, w] of active.entries()) {
    const title = titles[i]!;
    const dup = open.find((n) => n.title === title);
    if (dup) { if (dup.body !== w.text) await db.update(s.notifications).set({ body: w.text }).where(eq(s.notifications.id, dup.id)); continue; }
    await db.insert(s.notifications).values({ propertyId: conn.propertyId, audiencePermission: "integration.view", severity: w.severity, title, body: w.text, linkPath: "#/settings/shr/connection" });
  }
}
