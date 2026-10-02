/**
 * Automatic close day. Every minute: for each hotel with it switched on,
 * if the hotel's local time has passed the night-audit time on the day
 * after the business date, run Close day. If it's blocked, managers get a
 * notification and it tries again every 15 minutes.
 */
import { and, eq, gt, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { AuditBlocked, closeDay } from "./domain/nightAudit.js";
import { deliverPending, queueAuditReport } from "./domain/reportMail.js";
import { archiveAuditReports } from "./domain/reportArchive.js";
import { purgeExpiredIdImages } from "./domain/idScan.js";
import { runBillingReminders } from "./domain/billing.js";
import { releaseCutoffGroups } from "./domain/groups.js";
import { reconcileAllCrs } from "./domain/crsSync.js";
import { runScheduledAutomations } from "./domain/automations.js";
import { processOutbound } from "./integrations/shr/queue.js";
import { notifyHealth } from "./integrations/shr/health.js";
import { businessDate } from "./routes/auth.js";
import type { Ctx } from "./app.js";

const RETRY_MS = 15 * 60_000;
const lastTry = new Map<string, number>();

/** Hotel-local date and HH:MM for an instant. */
export function localNow(now: Date, timezone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** Due when the hotel's calendar is past the business date and it's past audit time (or more than a day behind). */
export function isDue(bd: string, local: { date: string; time: string }, auditTime: string) {
  if (local.date <= bd) return false;
  const dayAfter = new Date(bd + "T00:00:00Z"); dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
  const nextDay = dayAfter.toISOString().slice(0, 10);
  return local.date > nextDay || local.time >= auditTime;
}

async function notify(db: Db, propertyId: string, title: string, body: string, severity: "info" | "warning" | "critical") {
  // Don't repeat the same unread alert.
  const [dup] = await db.select({ id: s.notifications.id }).from(s.notifications)
    .where(and(eq(s.notifications.propertyId, propertyId), eq(s.notifications.title, title), sql`${s.notifications.readAt} is null`,
      gt(s.notifications.createdAt, new Date(Date.now() - 24 * 3600_000))));
  if (dup) return;
  await db.insert(s.notifications).values({ propertyId, audiencePermission: "night_audit.run", severity, title, body, linkPath: "#/audit" });
}

/** One pass over all hotels. `now` is injectable for tests. Returns what happened per hotel. */
export async function runAutoClose(ctx: Pick<Ctx, "db"> & Partial<Ctx>, now = new Date()) {
  const { db } = ctx;
  const out: { propertyId: string; result: string }[] = [];
  const props = await db.select().from(s.properties).where(eq(s.properties.autoCloseEnabled, true));
  for (const p of props) {
    // Up to 3 days per pass, if the server was off for a while.
    for (let i = 0; i < 3; i++) {
      const bd = await businessDate(ctx as Ctx, p.id, p.timezone);
      if (!isDue(bd, localNow(now, p.timezone), p.nightAuditTime ?? "03:00")) break;
      const prev = lastTry.get(`${p.id}:${bd}`);
      if (prev && now.getTime() - prev < RETRY_MS) { out.push({ propertyId: p.id, result: `waiting to retry ${bd}` }); break; }
      lastTry.set(`${p.id}:${bd}`, now.getTime());
      try {
        const r = await closeDay(db, p.id, bd, { userId: null, system: "auto_close" }, { autoNoShow: p.autoNoShow });
        out.push({ propertyId: p.id, result: `closed ${bd}` });
        await archiveAuditReports(db, p.id, bd, null).catch(() => null);
        await queueAuditReport(db, p.id, bd);
        await notify(db, p.id, `Day ${bd} closed automatically`,
          `Occupancy ${r.summary.occupancyPercent}% · room revenue $${(r.summary.roomRevenueCents / 100).toFixed(2)}${r.summary.autoNoShows ? ` · ${r.summary.autoNoShows} no-shows` : ""}${r.summary.autoExtended ? ` · ${r.summary.autoExtended} kept another night (not checked out)` : ""}${r.summary.drawersAutoClosed ? ` · ${r.summary.drawersAutoClosed} drawer(s) closed uncounted` : ""}`,
          r.summary.drawersAutoClosed || r.summary.autoExtended ? "warning" : "info");
      } catch (e) {
        if (e instanceof AuditBlocked) {
          const detail = e.problems.map((pr) => `${pr.label}: ${pr.items.map((x) => x.label).slice(0, 5).join(", ")}${pr.items.length > 5 ? "…" : ""}`).join(" | ");
          const values = { propertyId: p.id, businessDate: bd, status: "blocked" as const, mode: "automatic", startedAt: now, summary: { problems: e.problems } };
          await db.insert(s.nightAudits).values(values).onConflictDoUpdate({ target: [s.nightAudits.propertyId, s.nightAudits.businessDate], set: values });
          await notify(db, p.id, `Automatic close day is blocked (${bd})`, detail, "critical");
          out.push({ propertyId: p.id, result: `blocked ${bd}` });
        } else {
          await notify(db, p.id, `Automatic close day failed (${bd})`, String((e as Error)?.message ?? e), "critical");
          out.push({ propertyId: p.id, result: `error ${bd}` });
        }
        break;
      }
    }
  }
  return out;
}

/** For tests: forget retry timers. */
export const resetAutoCloseTimers = () => lastTry.clear();

let ticks = 0;

/** One local scheduler pass: hotel jobs keep running in the application process. */
export async function runScheduledJobs(ctx: Ctx, log: { error: (o: unknown, m?: string) => void }) {
    try { await runAutoClose(ctx); } catch (e) { log.error(e, "auto close failed"); }
    // Hourly: delete ID photos kept longer than the hotel allows.
    if (ticks++ % 60 === 0) { try { await purgeExpiredIdImages(ctx.db); } catch (e) { log.error(e, "ID photo purge failed"); } }
    // Every 15 minutes: subscription renewal / expired emails (each is sent once per paid-through date).
    if (ticks % 15 === 1) { try { await runBillingReminders(ctx.db, { mailer: ctx.platformMailer, log }); } catch (e) { log.error(e, "billing reminders failed"); } }
    // Every 15 minutes: groups past their cutoff give unbooked held rooms back to sale.
    if (ticks % 15 === 2) { try { await releaseCutoffGroups(ctx.db); } catch (e) { log.error(e, "group cutoff release failed"); } }
    // Every 5 minutes: compare what SHR should have (rooms, prices, min stay…) with what was sent; re-queue differences.
    if (ticks % 5 === 3) { try { await reconcileAllCrs(ctx.db); } catch (e) { log.error(e, "SHR 5-minute check failed"); } }
    // SHR outbox: send what's due (background only; front desk actions never wait for SHR).
    try { await processOutbound({ db: ctx.db, secrets: ctx.secrets }); } catch (e) { log.error(e, "SHR send failed"); }
    if (ticks % 5 === 1) {
      try { for (const c of await ctx.db.select().from(s.integrationConnections)) await notifyHealth(ctx.db, c); } catch (e) { log.error(e, "SHR health check failed"); }
    }
    // Night audit report emails: new ones, and retries of failed ones.
    try { await deliverPending(ctx); } catch (e) { log.error(e, "report email failed"); }
    // Every 15 minutes: run each hotel's "daily" automations (once per local day).
    if (ticks % 15 === 4) { try { await runScheduledAutomations(ctx); } catch (e) { log.error(e, "daily automations failed"); } }
}

export function startScheduler(ctx: Ctx, log: { error: (o: unknown, m?: string) => void }) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await runScheduledJobs(ctx, log); } finally { running = false; }
  };
  const timer = setInterval(tick, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
