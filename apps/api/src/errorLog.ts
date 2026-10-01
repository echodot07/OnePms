/**
 * Error monitoring, built in: every unexpected server error (HTTP 500) is
 * saved to error_events, grouped by kind and place, and the Super Admins get
 * an email the first time it happens (and again if it comes back after being
 * marked fixed), at most once an hour per error. Super Admin → Errors lists them.
 *
 * Only the error message, the route pattern (no ids or query) and a short
 * stack are kept: never request bodies, cookies, card or guest data.
 */
import type { FastifyBaseLogger, FastifyRequest } from "fastify";
import { eq, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { sha256 } from "./auth.js";
import type { PlatformMailer } from "./loginCode.js";
import { esc, mail, send, superAdminEmails } from "./domain/billing.js";

const lastMailed = new Map<string, number>();

/** Same error in the same place = same group, even with different ids or numbers in the message. */
const normalize = (m: string) => m.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>").replace(/\d+/g, "<n>").slice(0, 300);
/** Database errors list the values the query used (could be a guest name): those are dropped. Long digit runs (possible card or ID numbers) too. */
const scrub = (v: string) => v.replace(/\n?params: .*/g, "").replace(/\d{9,}/g, "[number]");

export async function recordServerError(db: Db, mailer: PlatformMailer | null, log: FastifyBaseLogger, err: any, req: FastifyRequest) {
  try {
    // A failed database query: keep the database's own reason ("relation … does not exist"), not the query text.
    const raw = err?.cause?.message && /^Failed query/.test(String(err?.message)) ? `Database: ${err.cause.message}` : String(err?.message ?? err ?? "Unknown error");
    const message = scrub(raw).slice(0, 1000);
    const route = req.routeOptions?.url ?? req.url.split("?")[0]!.replace(/[0-9a-f-]{36}/gi, ":id");
    const fingerprint = sha256(`${req.method} ${route} ${err?.name ?? ""} ${normalize(message)}`);
    const stack = scrub(String(err?.stack ?? "")).split("\n").slice(0, 12).join("\n").slice(0, 4000) || null;
    const [row] = await db.insert(s.errorEvents).values({ fingerprint, message, method: req.method, route, stack })
      .onConflictDoUpdate({ target: s.errorEvents.fingerprint, set: { count: sql`${s.errorEvents.count} + 1`, lastSeenAt: new Date(), message, stack, resolvedAt: null } })
      .returning({ id: s.errorEvents.id, count: s.errorEvents.count });
    const last = lastMailed.get(fingerprint) ?? 0;
    if (row && Date.now() - last > 3600_000) {
      lastMailed.set(fingerprint, Date.now());
      await send(mailer, log, await superAdminEmails(db), `OnePMS error: ${message.slice(0, 80)}`,
        mail("A server error happened", [
          `<b>${esc(message)}</b>`,
          `Where: <code>${esc(req.method)} ${esc(route)}</code> · seen ${row.count} time${row.count === 1 ? "" : "s"}`,
          "Details are in Super Admin → Errors. You'll get at most one email an hour about this error.",
        ], [], "OnePMS monitoring"), `error-${fingerprint.slice(0, 24)}-${Math.floor(Date.now() / 3600_000)}`);
    }
  } catch (e) {
    log.error({ err: e }, "couldn't record the error");
  }
}

export async function markErrorFixed(db: Db, id: string) {
  await db.update(s.errorEvents).set({ resolvedAt: new Date() }).where(eq(s.errorEvents.id, id));
}
