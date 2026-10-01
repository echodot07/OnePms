/**
 * The durable outbound queue: crs_messages rows (direction outbound) are
 * the jobs. A background pass (every minute from the scheduler) sends what
 * is due; front desk actions only insert rows, never call SHR.
 *
 * Statuses: queued (PENDING) → processing → succeeded (SUCCESS)
 *   | failed_retrying (RETRY_SCHEDULED) → … → dead_letter (DEAD_LETTER).
 * Retries: 1, 5, 15, 30, 60 minutes (±20% jitter), then dead letter and a
 * notification. Nothing is silently dropped: skips are logged with a reason.
 */
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { businessDate } from "../../routes/auth.js";
import type { Ctx } from "../../app.js";
import { buildAriMessage } from "./ari.js";
import { logSecurityEvent, MOCK_ENDPOINT, outboundCredentials, outboundReady, ProductionBlocked, productionHosts, type Connection, type Environment, type Secrets } from "./config.js";
import { createShrSecurityHeader } from "./security.js";
import { httpTransport, sendSoap, TransportError, type Transport } from "./soapClient.js";
import { buildSoapEnvelope, maskXml, parseSoapResponse, payloadHash } from "./xml.js";
import { mockTransport } from "./mockShr.js";

export const RETRY_MINUTES = [1, 5, 15, 30, 60];

/** Next try: the schedule above with ±20% jitter so retries don't bunch up. */
export function nextRetryAt(attempt: number, now: Date, random = Math.random) {
  const base = RETRY_MINUTES[Math.min(attempt, RETRY_MINUTES.length) - 1]!;
  return new Date(now.getTime() + base * 60_000 * (0.8 + random() * 0.4));
}

export interface QueueDeps { db: Db; secrets: Secrets; transport?: Transport }
type Msg = typeof s.crsMessages.$inferSelect;

/** One pass: sends everything due for every hotel whose interface is on. */
export async function processOutbound(deps: QueueDeps, o: { now?: Date; propertyId?: string; ids?: string[]; limit?: number; timeoutMs?: number } = {}) {
  const now = o.now ?? new Date();
  const conns = await deps.db.select().from(s.integrationConnections).where(and(
    eq(s.integrationConnections.enabled, true), sql`${s.integrationConnections.environment} <> 'disabled'`,
    o.propertyId ? eq(s.integrationConnections.propertyId, o.propertyId) : undefined,
  ));
  const results: { id: string; status: string; note: string }[] = [];
  for (const conn of conns) {
    // UAT/production without SHR's endpoint and login: changes wait in the queue (never failed or dropped).
    if ((conn.environment === "uat" || conn.environment === "production") && !outboundReady(conn)) continue;
    const due = await deps.db.select().from(s.crsMessages).where(and(
      eq(s.crsMessages.propertyId, conn.propertyId), eq(s.crsMessages.direction, "outbound"),
      inArray(s.crsMessages.status, ["queued", "failed_retrying"]),
      or(isNull(s.crsMessages.nextAttemptAt), lte(s.crsMessages.nextAttemptAt, now)),
      // MOCK only handles mock test messages: real changes stay queued for the real SHR.
      conn.environment === "mock" ? eq(s.crsMessages.isTest, true) : eq(s.crsMessages.isTest, false),
      o.ids?.length ? inArray(s.crsMessages.id, o.ids) : undefined,
    )).orderBy(s.crsMessages.createdAt).limit(o.limit ?? 25);
    for (const m of due) results.push(await sendOne(deps, conn, m, now, o.timeoutMs));
  }
  return results;
}

async function sendOne(deps: QueueDeps, conn: Connection, queued: Msg, now: Date, timeoutMs?: number) {
  const { db } = deps;
  const env = conn.environment as Environment;
  // Claim it (another pass can't take it at the same time).
  const [m] = await db.update(s.crsMessages).set({ status: "processing", attemptCount: sql`${s.crsMessages.attemptCount} + 1`, integrationId: conn.id, mode: env, updatedAt: new Date() })
    .where(and(eq(s.crsMessages.id, queued.id), inArray(s.crsMessages.status, ["queued", "failed_retrying"]))).returning();
  if (!m) return { id: queued.id, status: "skipped", note: "taken by another pass" };
  const finish = async (set: Partial<typeof s.crsMessages.$inferInsert>) => {
    await db.update(s.crsMessages).set({ ...set, updatedAt: new Date() }).where(eq(s.crsMessages.id, m.id));
  };

  const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, conn.propertyId));
  const bd = await businessDate({ db } as Ctx, conn.propertyId, p!.tz);
  let build;
  try { build = await buildAriMessage(db, conn.propertyId, conn.hotelCode ?? "", m, bd); } catch (e: any) {
    build = { kind: "error" as const, problems: [{ reason: "build_failed", code: null, detail: String(e?.message ?? e) }] };
  }
  if (build.kind === "skip") {
    await finish({ status: "succeeded", processedAt: new Date(), lastError: null, dbResult: { skipped: build.reason } });
    return { id: m.id, status: "succeeded", note: build.reason };
  }
  if (build.kind === "error") {
    await finish({ status: "dead_letter", lastError: build.problems.map((x) => x.detail).join("; "), mappingResult: { problems: build.problems } });
    for (const pr of build.problems) await db.insert(s.crsDeadLetters).values({ propertyId: conn.propertyId, crsMessageId: m.id, reason: pr.reason, remoteCode: pr.code, detail: pr.detail });
    return { id: m.id, status: "dead_letter", note: build.problems[0]?.detail ?? "error" };
  }

  const url = env === "mock" ? MOCK_ENDPOINT : conn.endpoint ?? "";
  const creds = env === "mock" ? { mode: "wsse_text" as const, username: "onepms-mock", password: "mock-only" } : outboundCredentials(conn, deps.secrets);
  const security = createShrSecurityHeader({ ...creds, now });
  const xml = buildSoapEnvelope({ body: build.body, messageId: m.externalMessageId, action: build.bodyName, to: url, ...(security.soap ? { security: security.soap } : {}) });
  const requestXml = maskXml(xml);
  await finish({ requestXml, payloadHash: payloadHash(xml), operation: build.bodyName, correlationId: m.correlationId ?? m.id, mappingResult: { summary: build.summary, items: build.items } });

  if (env === "shadow") {
    await finish({ status: "succeeded", processedAt: new Date(), dbResult: { shadow: true, note: "Built and logged, not sent: SHADOW mode (your current PMS is still live)" } });
    return { id: m.id, status: "succeeded", note: "shadow: not sent" };
  }

  const attempt = async (x: { httpStatus?: number | null; responseBody?: string | null; error?: string | null; durationMs?: number }) =>
    db.insert(s.crsDeliveryAttempts).values({ crsMessageId: m.id, attemptNumber: m.attemptCount, httpStatus: x.httpStatus ?? null, requestBody: requestXml, responseBody: x.responseBody ? maskXml(x.responseBody) : null, error: x.error ?? null, durationMs: x.durationMs ?? null });
  const retryOrDead = async (error: string, httpStatus: number | null, responseXml: string | null) => {
    const dead = m.attemptCount >= RETRY_MINUTES.length + 1;
    await finish(dead
      ? { status: "dead_letter", lastError: `${error} (gave up after ${m.attemptCount} tries)`, httpStatus, responseXml, nextAttemptAt: null }
      : { status: "failed_retrying", lastError: error, httpStatus, responseXml, nextAttemptAt: nextRetryAt(m.attemptCount, now) });
    if (dead) {
      await db.insert(s.crsDeadLetters).values({ propertyId: conn.propertyId, crsMessageId: m.id, reason: "retries_exhausted", detail: error });
      if (!m.isTest) await db.insert(s.notifications).values({ propertyId: conn.propertyId, audiencePermission: "integration.view", severity: "critical", title: "SHR update failed after all retries", body: `${build.summary}: ${error}`, linkPath: "#/settings/shr/errors" });
    }
    await db.update(s.integrationConnections).set({ consecutiveFailures: sql`${s.integrationConnections.consecutiveFailures} + 1`, lastError: error, lastErrorAt: new Date(), ...(httpStatus === 401 || httpStatus === 403 ? { authFailures: sql`${s.integrationConnections.authFailures} + 1` } : {}) }).where(eq(s.integrationConnections.id, conn.id));
    return { id: m.id, status: dead ? "dead_letter" : "failed_retrying", note: error };
  };

  let res;
  try {
    res = await sendSoap(env, { url, xml, soapAction: build.bodyName, headers: security.http, timeoutMs: timeoutMs ?? conn.timeoutMs }, env === "mock" ? mockTransport : deps.transport ?? httpTransport, productionHosts(conn));
  } catch (e: any) {
    if (e instanceof ProductionBlocked) {
      await logSecurityEvent(db, conn.propertyId, "outbound_blocked", { environment: env, host: url.replace(/^(\w+:\/\/[^/]+).*$/, "$1"), messageId: m.externalMessageId, reason: e.message });
      await attempt({ error: e.message });
      await finish({ status: "dead_letter", lastError: e.message });
      await db.insert(s.crsDeadLetters).values({ propertyId: conn.propertyId, crsMessageId: m.id, reason: "blocked", detail: e.message });
      return { id: m.id, status: "dead_letter", note: e.message };
    }
    const err = e instanceof TransportError ? e : new TransportError("network", String(e?.message ?? e), 0);
    await attempt({ error: err.message, durationMs: err.durationMs });
    return retryOrDead(err.kind === "timeout" ? `Timeout: ${err.message}` : err.message, null, null);
  }

  await attempt({ httpStatus: res.status, responseBody: res.body, durationMs: res.durationMs });
  let parsed;
  try { parsed = parseSoapResponse(res.body); } catch {
    return retryOrDead(`HTTP ${res.status}: SHR's answer wasn't a SOAP message`, res.status, maskXml(res.body.slice(0, 20_000)));
  }
  const responseXml = maskXml(res.body);
  if (parsed.fault) {
    const msg = `SOAP fault ${parsed.fault.code}: ${parsed.fault.reason}`;
    if (/client|authentication|security/i.test(parsed.fault.code)) {
      // The request itself is wrong (or credentials): retrying the same bytes won't help, but credentials can be fixed, so retry on schedule.
      if (/authentication|security/i.test(parsed.fault.code)) await db.update(s.integrationConnections).set({ authFailures: sql`${s.integrationConnections.authFailures} + 1` }).where(eq(s.integrationConnections.id, conn.id));
    }
    return retryOrDead(msg, res.status, responseXml);
  }
  if (res.status >= 500) return retryOrDead(`HTTP ${res.status} from SHR`, res.status, responseXml);
  if (parsed.result && !parsed.result.success) {
    const msg = `SHR rejected it: ${parsed.result.errors.map((x) => `${x.code ?? ""} ${x.text}`.trim()).join("; ")}`;
    await finish({ status: "dead_letter", lastError: msg, httpStatus: res.status, responseXml });
    await db.insert(s.crsDeadLetters).values({ propertyId: conn.propertyId, crsMessageId: m.id, reason: "rejected_by_shr", detail: msg });
    return { id: m.id, status: "dead_letter", note: msg };
  }
  await finish({ status: "succeeded", processedAt: new Date(), lastError: null, httpStatus: res.status, responseXml, nextAttemptAt: null, dbResult: { warnings: parsed.result?.warnings ?? [] } });
  await db.update(s.integrationConnections).set({ lastSuccessAt: new Date(), lastAriAt: new Date(), consecutiveFailures: 0, lastError: null }).where(eq(s.integrationConnections.id, conn.id));
  return { id: m.id, status: "succeeded", note: build.summary };
}
