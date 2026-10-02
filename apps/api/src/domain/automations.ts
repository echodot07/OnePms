/**
 * Automation Engine. Hotels turn on "when X happens, do Y" rules; this runs
 * them. Triggers are events (fired from the matching code path) or the daily
 * scheduled pass. Actions open a Task Center task or raise a notification.
 *
 * Everything an action does is safe and reversible (a task or an alert) — no
 * automation can move money or change a reservation, so a misconfigured rule
 * can only create noise, never damage.
 */
import { and, eq, inArray } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { openTask } from "../routes/tasks.js";

/** Hotel-local calendar date (YYYY-MM-DD) for an instant. */
const localDate = (now: Date, timezone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

export const TRIGGERS = [
  { id: "reservation.created", label: "A reservation is created", kind: "event" },
  { id: "reservation.checked_out", label: "A guest checks out", kind: "event" },
  { id: "daily", label: "Once a day (hotel's morning)", kind: "scheduled" },
] as const;
export type TriggerId = (typeof TRIGGERS)[number]["id"];

export const ACTIONS = [
  { id: "create_task", label: "Open a task" },
  { id: "notify", label: "Send an alert" },
] as const;

/** Values an event hands the engine, used to fill {{guest}} / {{room}} / {{confirmation}}. */
export interface AutomationContext {
  guest?: string | null;
  room?: string | null;
  confirmation?: string | null;
  reservationId?: string | null;
  roomId?: string | null;
}

const fill = (text: string, c: AutomationContext) =>
  text.replace(/\{\{\s*(guest|room|confirmation)\s*\}\}/g, (_, k) => String((c as Record<string, unknown>)[k] ?? "")).trim();

/** Run every enabled rule for one trigger on one hotel. Never throws into the caller. */
export async function runAutomations(ctx: Ctx, propertyId: string, trigger: TriggerId, context: AutomationContext = {}) {
  let rules: (typeof s.automations.$inferSelect)[] = [];
  try {
    rules = await ctx.db.select().from(s.automations)
      .where(and(eq(s.automations.propertyId, propertyId), eq(s.automations.trigger, trigger), eq(s.automations.enabled, true)));
  } catch { return; }
  for (const rule of rules) {
    try {
      await runOne(ctx, rule, context);
      await ctx.db.update(s.automations).set({ lastRunAt: new Date(), runCount: (rule.runCount ?? 0) + 1 }).where(eq(s.automations.id, rule.id));
    } catch { /* one bad rule never blocks the others or the caller */ }
  }
}

async function runOne(ctx: Ctx, rule: typeof s.automations.$inferSelect, c: AutomationContext) {
  const cfg = (rule.config ?? {}) as Record<string, any>;
  if (rule.action === "create_task") {
    await openTask(ctx, rule.propertyId, {
      title: fill(String(cfg.title ?? rule.name), c) || rule.name,
      detail: cfg.detail ? fill(String(cfg.detail), c) : null,
      category: cfg.category ?? "general",
      priority: cfg.priority ?? "normal",
      audiencePermission: cfg.audiencePermission ?? "task.view",
      dueAt: cfg.dueInHours ? new Date(Date.now() + Number(cfg.dueInHours) * 3600_000) : null,
      reservationId: c.reservationId ?? null,
      roomId: c.roomId ?? null,
      source: "automation",
    });
  } else if (rule.action === "notify") {
    await ctx.db.insert(s.notifications).values({
      propertyId: rule.propertyId,
      audiencePermission: cfg.audiencePermission ?? "dashboard.view",
      severity: cfg.severity === "critical" || cfg.severity === "warning" ? cfg.severity : "info",
      title: fill(String(cfg.title ?? rule.name), c) || rule.name,
      body: cfg.body ? fill(String(cfg.body), c) : null,
      linkPath: c.reservationId ? `#/reservations/${c.reservationId}` : null,
    });
  }
}

/**
 * The daily scheduled pass: once per hotel per local day, run the "daily" rules.
 * Called from the scheduler; `now` is injectable for tests.
 */
export async function runScheduledAutomations(ctx: Ctx, now = new Date()) {
  const props = await ctx.db.select({ id: s.properties.id, tz: s.properties.timezone }).from(s.properties);
  const out: { propertyId: string; ran: number }[] = [];
  for (const p of props) {
    const today = localDate(now, p.tz);
    const rules = await ctx.db.select().from(s.automations)
      .where(and(eq(s.automations.propertyId, p.id), eq(s.automations.trigger, "daily"), eq(s.automations.enabled, true)));
    const due = rules.filter((r) => r.lastRunDate !== today);
    for (const rule of due) {
      try {
        await runOne(ctx, rule, {});
        await ctx.db.update(s.automations).set({ lastRunAt: now, lastRunDate: today, runCount: (rule.runCount ?? 0) + 1 }).where(eq(s.automations.id, rule.id));
      } catch { /* keep going */ }
    }
    if (due.length) out.push({ propertyId: p.id, ran: due.length });
  }
  return out;
}

/** Shape check for an automation's config when it's saved. Returns a cleaned config or throws a message. */
export function validateConfig(action: string, config: Record<string, unknown>): Record<string, unknown> {
  if (action === "create_task") {
    const title = String(config.title ?? "").trim();
    if (!title) throw new Error("Give the task a title.");
    return {
      title: title.slice(0, 200),
      detail: config.detail ? String(config.detail).slice(0, 2000) : undefined,
      category: ["front_desk", "housekeeping", "maintenance", "manager", "general"].includes(String(config.category)) ? config.category : "general",
      priority: ["low", "normal", "high", "urgent"].includes(String(config.priority)) ? config.priority : "normal",
      audiencePermission: config.audiencePermission ? String(config.audiencePermission).slice(0, 60) : "task.view",
      dueInHours: config.dueInHours != null && config.dueInHours !== "" ? Math.max(0, Math.min(2160, Number(config.dueInHours))) : undefined,
    };
  }
  if (action === "notify") {
    const title = String(config.title ?? "").trim();
    if (!title) throw new Error("Give the alert a title.");
    return {
      title: title.slice(0, 200),
      body: config.body ? String(config.body).slice(0, 2000) : undefined,
      audiencePermission: config.audiencePermission ? String(config.audiencePermission).slice(0, 60) : "dashboard.view",
      severity: ["info", "warning", "critical"].includes(String(config.severity)) ? config.severity : "info",
    };
  }
  throw new Error("Unknown action.");
}
