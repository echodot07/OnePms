/**
 * Hotel subscriptions paid by hand to the OnePMS operator (cash, Cash App,
 * Venmo, Zelle). No card processor: the hotel reports a payment, the Super
 * Admin confirms it, and the paid-through date moves forward.
 *
 * Emails (through the platform mailer, e.g. Resend):
 * - N days (default 7) before the paid period ends: to the hotel's Owners and the Super Admins;
 * - the day after it ends: "expired" to both; billing becomes past due;
 * - a payment reported by a hotel: to the Super Admins;
 * - confirmed / rejected: to the hotel's Owners.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { PlatformMailer } from "../loginCode.js";
import { HttpError } from "../auth.js";
import { writeAudit } from "../audit.js";
import { renderEmail, type EmailParts } from "../emailTheme.js";

export const PAY_METHODS = ["cash", "cash_app", "venmo", "zelle", "other"] as const;
export type PayMethod = (typeof PAY_METHODS)[number];
export const METHOD_LABEL: Record<PayMethod, string> = { cash: "Cash", cash_app: "Cash App", venmo: "Venmo", zelle: "Zelle", other: "Other" };

export type BillingSettings = {
  cashAppTag: string; venmoHandle: string; zelleContact: string; cashNote: string; otherNote: string;
  /** Days before the paid period ends to send the renewal email. */
  reminderDays: number;
  /** Extra address for Super Admin billing emails (besides Super Admin accounts). */
  billingEmail: string;
  /** Suspend a hotel this many days after its paid period ends; null = never automatically. */
  suspendAfterDays: number | null;
};
export const DEFAULT_BILLING: BillingSettings = { cashAppTag: "", venmoHandle: "", zelleContact: "", cashNote: "", otherNote: "", reminderDays: 7, billingEmail: "", suspendAfterDays: null };

export async function billingSettings(db: Db): Promise<BillingSettings> {
  const [row] = await db.select().from(s.platformSettings).where(eq(s.platformSettings.id, "main"));
  return { ...DEFAULT_BILLING, ...((row?.data as { billing?: Partial<BillingSettings> } | undefined)?.billing ?? {}) };
}
export async function saveBillingSettings(db: Db, b: BillingSettings) {
  const [row] = await db.select().from(s.platformSettings).where(eq(s.platformSettings.id, "main"));
  const data = { ...((row?.data as object) ?? {}), billing: b };
  await db.insert(s.platformSettings).values({ id: "main", data, updatedAt: new Date() })
    .onConflictDoUpdate({ target: s.platformSettings.id, set: { data, updatedAt: new Date() } });
}

/** How the hotel can pay, only the methods the operator filled in. */
export function howToPay(b: BillingSettings) {
  return [
    b.cashAppTag && { method: "cash_app", label: "Cash App", to: b.cashAppTag },
    b.venmoHandle && { method: "venmo", label: "Venmo", to: b.venmoHandle },
    b.zelleContact && { method: "zelle", label: "Zelle", to: b.zelleContact },
    b.cashNote && { method: "cash", label: "Cash", to: b.cashNote },
    b.otherNote && { method: "other", label: "Other", to: b.otherNote },
  ].filter(Boolean) as { method: PayMethod; label: string; to: string }[];
}

// ---------------------------------------------------------------- Dates (YYYY-MM-DD, calendar only)
export const todayIn = (tz: string, now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
const toUtc = (d: string) => new Date(d + "T00:00:00Z");
const fmt = (d: Date) => d.toISOString().slice(0, 10);
export const addDaysIso = (d: string, n: number) => { const x = toUtc(d); x.setUTCDate(x.getUTCDate() + n); return fmt(x); };
export const daysBetween = (a: string, b: string) => Math.round((toUtc(b).getTime() - toUtc(a).getTime()) / 86_400_000);
/** First day + N months − 1 day: Nov 1 + 1 month → Nov 30; Jan 31 + 1 month → Feb 28. */
export function periodEnd(start: string, months: number) {
  const [y, m, d] = start.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return addDaysIso(fmt(target), -1);
}
/** A renewal starts the day after the current paid period, or today if it already ended. */
export function renewalStart(paidThrough: string | null, today: string) {
  return paidThrough && paidThrough >= today ? addDaysIso(paidThrough, 1) : today;
}

// ---------------------------------------------------------------- Who to email
export async function hotelOwnerEmails(db: Db, organizationId: string) {
  const rows = await db.select({ email: s.users.email }).from(s.memberships)
    .innerJoin(s.users, eq(s.users.id, s.memberships.userId)).innerJoin(s.roles, eq(s.roles.id, s.memberships.roleId))
    .innerJoin(s.properties, eq(s.properties.id, s.memberships.propertyId))
    .where(and(eq(s.properties.organizationId, organizationId), eq(s.roles.name, "Owner"), eq(s.users.isActive, true), eq(s.memberships.isActive, true)));
  return [...new Set(rows.map((r) => r.email))];
}
export async function superAdminEmails(db: Db, b?: BillingSettings) {
  const rows = await db.select({ email: s.users.email }).from(s.users).where(and(eq(s.users.isSuperAdmin, true), eq(s.users.isActive, true)));
  const extra = (b ?? (await billingSettings(db))).billingEmail.trim();
  return [...new Set([...rows.map((r) => r.email), ...(extra ? [extra] : [])])];
}

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const usd = (c: number | null | undefined) => (c == null ? "—" : `$${(c / 100).toFixed(2)}`);
const nice = (d: string | null) => (d ? toUtc(d).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" }) : "—");
const APP_URL = () => (process.env.ONEPMS_PUBLIC_URL ?? "https://pms.onedashboard.info").replace(/\/$/, "");

/** An email in the OnePMS look: heading, lines, optional "how to pay" list, and any extra parts (badge, highlight, details). */
export function mail(title: string, lines: string[], pay: ReturnType<typeof howToPay> = [], footer = "OnePMS billing", extra: Partial<EmailParts> = {}) {
  const payRows = pay.map((x) => [x.label, x.to] as [string, string]);
  return renderEmail({
    title, html: lines, footer,
    button: { label: "Open OnePMS", url: APP_URL() },
    ...(payRows.length ? { rows: payRows, rowsTitle: "How to pay", note: "After paying, open OnePMS → Administration → OnePMS subscription → Report your payment, and attach a screenshot." } : {}),
    ...extra,
  });
}

type Mailer = PlatformMailer | null;
type Log = { warn?: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };
export async function send(mailer: Mailer, log: Log | undefined, to: string[], subject: string, body: { html: string; text: string }, key: string) {
  if (!to.length) return false;
  if (!mailer) { log?.warn?.({ to, subject }, "billing email not sent: no platform mailer (set RESEND_API_KEY)"); return false; }
  try { await mailer.send({ to, subject, ...body }, key); return true; }
  catch (e) { log?.error(e, `billing email failed: ${subject}`); return false; }
}

// ---------------------------------------------------------------- Payments
type Org = typeof s.organizations.$inferSelect;
async function orgWithTz(db: Db, organizationId: string) {
  const [row] = await db.select({ org: s.organizations, tz: s.properties.timezone, propertyId: s.properties.id }).from(s.organizations)
    .leftJoin(s.properties, eq(s.properties.organizationId, s.organizations.id)).where(eq(s.organizations.id, organizationId));
  if (!row) throw new HttpError(404, "Hotel account not found");
  return { org: row.org, tz: row.tz ?? "America/Chicago", propertyId: row.propertyId };
}

/**
 * Confirm a payment: the paid period runs from the day after the current
 * paid-through date (or today if expired) for the payment's months.
 * Billing becomes "Paying"; a hotel suspended automatically for non-payment is reactivated.
 */
export async function confirmPayment(db: Db, paymentId: string, by: { userId: string; ip: string }, opts: { mailer: Mailer; log?: Log; now?: Date }) {
  const [p] = await db.select().from(s.platformPayments).where(eq(s.platformPayments.id, paymentId));
  if (!p) throw new HttpError(404, "Payment not found");
  if (p.status !== "pending") throw new HttpError(409, `This payment is already ${p.status}.`);
  const { org, tz, propertyId } = await orgWithTz(db, p.organizationId);
  const from = renewalStart(org.paidThrough, todayIn(tz, opts.now));
  const to = periodEnd(from, p.months);
  const reactivate = org.status === "suspended" && (org.suspendReason ?? "").startsWith(AUTO_SUSPEND);
  await db.transaction(async (tx) => {
    const [ok] = await tx.update(s.platformPayments).set({ status: "confirmed", periodFrom: from, periodTo: to, confirmedBy: by.userId, confirmedAt: new Date() })
      .where(and(eq(s.platformPayments.id, paymentId), eq(s.platformPayments.status, "pending"))).returning({ id: s.platformPayments.id });
    if (!ok) throw new HttpError(409, "This payment was just handled by someone else.");
    await tx.update(s.organizations).set({
      paidThrough: to, billingStatus: "active", renewalNoticeFor: null, expiredNoticeFor: null,
      ...(reactivate ? { status: "active", suspendedAt: null, suspendReason: null } : {}),
    }).where(eq(s.organizations.id, org.id));
    await writeAudit(tx, { propertyId: propertyId ?? null, actorUserId: by.userId, action: "platform.payment_confirmed", subjectType: "platform_payment", subjectId: paymentId,
      after: { hotel: org.name, amount: usd(p.amountCents), method: METHOD_LABEL[p.method as PayMethod], months: p.months, paidThrough: to, reactivated: reactivate || undefined }, ipAddress: by.ip });
  });
  const owners = await hotelOwnerEmails(db, org.id);
  await send(opts.mailer, opts.log, owners, `Payment received: ${org.name} is paid through ${nice(to)}`,
    mail("Thank you, your payment is confirmed", [
      `Hi ${esc(org.name)} team, we received your payment. Your OnePMS subscription is active and paid through <b>${nice(to)}</b>.`,
    ], [], "OnePMS billing", {
      preheader: `${usd(p.amountCents)} received · paid through ${nice(to)}`,
      badge: { text: reactivate ? "Payment confirmed · account reactivated" : "Payment confirmed", tone: "green" },
      hero: { label: "Amount received", value: usd(p.amountCents), sub: `Paid through ${nice(to)}` },
      rowsTitle: "Receipt",
      rows: [
        ["Hotel", org.name],
        ["Paid with", METHOD_LABEL[p.method as PayMethod]],
        ...(p.reference ? [["Reference", p.reference] as [string, string]] : []),
        ["Months", `${p.months} month${p.months === 1 ? "" : "s"}`],
        ["Covers", `${nice(from)} – ${nice(to)}`],
        ["Confirmed", nice(todayIn(tz, opts.now))],
      ],
      button: { label: "View billing in OnePMS", url: `${APP_URL()}/#/settings/billing` },
      note: "Keep this email as your receipt. Questions about billing? Reply from OnePMS → Support.",
    }), `pay-confirmed-${paymentId}`);
  return { periodFrom: from, periodTo: to, reactivated: reactivate };
}

export async function rejectPayment(db: Db, paymentId: string, reason: string, by: { userId: string; ip: string }, opts: { mailer: Mailer; log?: Log }) {
  const [p] = await db.select().from(s.platformPayments).where(eq(s.platformPayments.id, paymentId));
  if (!p) throw new HttpError(404, "Payment not found");
  if (p.status !== "pending") throw new HttpError(409, `This payment is already ${p.status}.`);
  const { org, propertyId } = await orgWithTz(db, p.organizationId);
  await db.update(s.platformPayments).set({ status: "rejected", rejectReason: reason, confirmedBy: by.userId, confirmedAt: new Date() }).where(eq(s.platformPayments.id, paymentId));
  await writeAudit(db, { propertyId: propertyId ?? null, actorUserId: by.userId, action: "platform.payment_rejected", subjectType: "platform_payment", subjectId: paymentId, after: { hotel: org.name, amount: usd(p.amountCents), reason }, ipAddress: by.ip });
  const b = await billingSettings(db);
  await send(opts.mailer, opts.log, await hotelOwnerEmails(db, org.id), `Payment not confirmed: ${org.name}`,
    mail("We couldn't confirm your payment", [
      `The ${usd(p.amountCents)} ${esc(METHOD_LABEL[p.method as PayMethod])} payment you reported for <b>${esc(org.name)}</b> wasn't found.`,
      `Reason: ${esc(reason)}`,
      org.paidThrough ? `Your subscription is paid through <b>${nice(org.paidThrough)}</b>.` : "",
    ].filter(Boolean), howToPay(b)), `pay-rejected-${paymentId}`);
}

/** A hotel says it paid: saved as pending, and the Super Admins are told. */
export async function reportPayment(db: Db, organizationId: string, b: { amountCents: number; method: PayMethod; months: number; reference: string | null; note: string | null; proofImage?: Buffer | null; proofContentType?: string | null },
  by: { userId: string; email: string; ip: string }, opts: { mailer: Mailer; log?: Log }) {
  const { org, propertyId } = await orgWithTz(db, organizationId);
  const [pending] = await db.select({ n: sql<number>`count(*)::int` }).from(s.platformPayments).where(and(eq(s.platformPayments.organizationId, organizationId), eq(s.platformPayments.status, "pending")));
  if (pending!.n >= 3) throw new HttpError(429, "You already have payments waiting to be confirmed. Wait for OnePMS to check them.");
  const [row] = await db.insert(s.platformPayments).values({ organizationId, ...b, status: "pending", reportedBy: by.userId }).returning({ id: s.platformPayments.id, status: s.platformPayments.status });
  await writeAudit(db, { propertyId: propertyId ?? null, actorUserId: by.userId, action: "platform.payment_reported", subjectType: "platform_payment", subjectId: row!.id,
    after: { hotel: org.name, amount: usd(b.amountCents), method: METHOD_LABEL[b.method], months: b.months, reference: b.reference, screenshot: !!b.proofImage }, ipAddress: by.ip });
  await send(opts.mailer, opts.log, await superAdminEmails(db), `Payment reported: ${org.name} ${usd(b.amountCents)} by ${METHOD_LABEL[b.method]}`,
    mail("A hotel reported a payment", [
      `<b>${esc(org.name)}</b> says it paid <b>${usd(b.amountCents)}</b> by ${esc(METHOD_LABEL[b.method])} for ${b.months} month${b.months === 1 ? "" : "s"}.`,
      b.reference ? `Reference: <b>${esc(b.reference)}</b>` : "No reference given.",
      b.note ? `Note: ${esc(b.note)}` : "",
      b.proofImage ? "They attached a screenshot of the payment: open it in Super Admin → Billing." : "No screenshot attached.",
      `Reported by ${esc(by.email)}. Check your ${esc(METHOD_LABEL[b.method])} account, then confirm or reject it in Super Admin → Billing.`,
    ].filter(Boolean)), `pay-reported-${row!.id}`);
  return row!;
}

// ---------------------------------------------------------------- Reminders (scheduler)
export const AUTO_SUSPEND = "Payment overdue";

/**
 * One pass over all hotels with a paid-through date:
 * - within `reminderDays` of the end: renewal email once per paid-through date;
 * - past the end: billing → past due, "expired" email once;
 * - past the end by `suspendAfterDays` (if set): suspended (reactivated when a payment is confirmed).
 */
export async function runBillingReminders(db: Db, opts: { mailer: Mailer; log?: Log; now?: Date }) {
  const b = await billingSettings(db);
  const pay = howToPay(b);
  const out: { hotel: string; did: string }[] = [];
  const rows = await db.select({ org: s.organizations, tz: s.properties.timezone, propertyId: s.properties.id }).from(s.organizations)
    .innerJoin(s.properties, eq(s.properties.organizationId, s.organizations.id))
    .where(and(sql`${s.organizations.paidThrough} is not null`, inArray(s.organizations.billingStatus, ["trial", "active", "past_due"])));
  let admins: string[] | null = null;
  const adminList = async () => (admins ??= await superAdminEmails(db, b));
  for (const { org, tz, propertyId } of rows) {
    const today = todayIn(tz, opts.now);
    const end = org.paidThrough!;
    const left = daysBetween(today, end); // 0 = last paid day is today
    const price = org.planPriceCents;
    if (left >= 0 && left <= b.reminderDays && org.renewalNoticeFor !== end && org.status === "active") {
      const when = left === 0 ? "today" : left === 1 ? "tomorrow" : `in ${left} days`;
      const owners = await hotelOwnerEmails(db, org.id);
      await send(opts.mailer, opts.log, owners, `Your OnePMS subscription ends ${when} (${nice(end)})`,
        mail(`Your OnePMS subscription ends ${when}`, [
          `<b>${esc(org.name)}</b> is paid through <b>${nice(end)}</b>.`,
          price != null ? `To keep using OnePMS, renew for <b>${usd(price)}</b> a month.` : "To keep using OnePMS, please renew.",
        ], pay), `renew-${org.id}-${end}`);
      await send(opts.mailer, opts.log, await adminList(), `Renewal due: ${org.name} ends ${nice(end)}`,
        mail("A hotel's subscription is ending soon", [`<b>${esc(org.name)}</b> is paid through <b>${nice(end)}</b> (${when}).`, `Owner email${owners.length === 1 ? "" : "s"}: ${esc(owners.join(", ") || "none")}`, `Monthly price: ${usd(price)}`]),
        `renew-admin-${org.id}-${end}`);
      await db.update(s.organizations).set({ renewalNoticeFor: end }).where(eq(s.organizations.id, org.id));
      await writeAudit(db, { propertyId, actorUserId: null, actorSystem: "billing", action: "platform.renewal_reminder_sent", subjectType: "organization", subjectId: org.id, after: { paidThrough: end, daysLeft: left, to: owners.length } });
      out.push({ hotel: org.name, did: `reminder (${left} days left)` });
    }
    if (left < 0 && org.expiredNoticeFor !== end) {
      const owners = await hotelOwnerEmails(db, org.id);
      await send(opts.mailer, opts.log, owners, `Your OnePMS subscription has ended`,
        mail("Your OnePMS subscription has ended", [
          `<b>${esc(org.name)}</b> was paid through <b>${nice(end)}</b>.`,
          b.suspendAfterDays != null ? `Please renew now. The account is paused ${b.suspendAfterDays === 0 ? "now" : `after ${b.suspendAfterDays} day${b.suspendAfterDays === 1 ? "" : "s"}`} if it isn't renewed.` : "Please renew now to keep using OnePMS.",
        ], pay), `expired-${org.id}-${end}`);
      await send(opts.mailer, opts.log, await adminList(), `Expired: ${org.name} (paid through ${nice(end)})`,
        mail("A hotel's subscription has ended", [`<b>${esc(org.name)}</b> was paid through <b>${nice(end)}</b>. Billing is now "Past due".`, `Owner email${owners.length === 1 ? "" : "s"}: ${esc(owners.join(", ") || "none")}`]),
        `expired-admin-${org.id}-${end}`);
      await db.update(s.organizations).set({ billingStatus: "past_due", expiredNoticeFor: end }).where(eq(s.organizations.id, org.id));
      await writeAudit(db, { propertyId, actorUserId: null, actorSystem: "billing", action: "platform.subscription_expired", subjectType: "organization", subjectId: org.id, after: { paidThrough: end } });
      out.push({ hotel: org.name, did: "expired" });
    }
    if (left < 0 && b.suspendAfterDays != null && -left > b.suspendAfterDays && org.status === "active") {
      await db.update(s.organizations).set({ status: "suspended", suspendedAt: new Date(), suspendReason: `${AUTO_SUSPEND} (paid through ${end})` }).where(eq(s.organizations.id, org.id));
      if (propertyId) {
        const ids = (await db.select({ id: s.memberships.userId }).from(s.memberships).where(eq(s.memberships.propertyId, propertyId))).map((r) => r.id);
        if (ids.length) await db.update(s.sessions).set({ revokedAt: new Date() }).where(and(inArray(s.sessions.userId, ids), sql`${s.sessions.revokedAt} is null`));
      }
      await writeAudit(db, { propertyId, actorUserId: null, actorSystem: "billing", action: "platform.hotel_suspended", subjectType: "organization", subjectId: org.id, after: { reason: `${AUTO_SUSPEND} (paid through ${end})`, automatic: true } });
      out.push({ hotel: org.name, did: "suspended" });
    }
  }
  return out;
}

/** What a hotel sees about its own subscription. */
export function billingState(org: Pick<Org, "paidThrough" | "billingStatus" | "planPriceCents">, tz: string, reminderDays: number, now?: Date) {
  const today = todayIn(tz, now);
  const daysLeft = org.paidThrough ? daysBetween(today, org.paidThrough) : null;
  const level = daysLeft == null ? "none" : daysLeft < 0 ? "expired" : daysLeft <= reminderDays ? "soon" : "ok";
  return { paidThrough: org.paidThrough, billingStatus: org.billingStatus, planPriceCents: org.planPriceCents, daysLeft, level, nextStart: renewalStart(org.paidThrough, today) };
}
