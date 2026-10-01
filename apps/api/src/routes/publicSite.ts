/**
 * The public OnePMS website (landing page, legal pages, contact and privacy
 * request forms). No sign-in.
 *
 * Business details shown on the site (company name, address, contact emails,
 * price wording, refund window, governing state, policy date, status note)
 * are edited by the Super Admin in Super Admin → Website, never hard-coded.
 * Contact and privacy requests are saved, emailed to the Super Admins, and
 * answered in Super Admin → Website.
 */
import type { FastifyPluginAsync } from "fastify";
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, requireSuperAdmin } from "../auth.js";
import { writeAudit } from "../audit.js";
import { requireCaptcha } from "../captcha.js";
import { esc, mail, send, superAdminEmails } from "../domain/billing.js";

/** Addresses served by the public website (site.html). "/" is decided in app.ts (visitor or signed in). */
export const SITE_PATHS = ["/welcome", "/legal", "/privacy", "/terms", "/refunds", "/cookies", "/data", "/acceptable-use", "/security", "/accessibility", "/contact", "/privacy-request", "/status"];

export type SiteSettings = {
  brandName: string;
  /** Registered business name, e.g. "OnePMS LLC". Empty = not filled in yet. */
  legalName: string;
  address: string;
  contactEmail: string;
  privacyEmail: string;
  phone: string;
  /** US state whose law governs the Terms, e.g. "Texas". */
  governingState: string;
  pricingHeadline: string;
  pricingDetail: string;
  /** Days after the first payment in which a new hotel can ask for a full refund (0 = none). */
  refundFirstDays: number;
  /** Date the current policies took effect (YYYY-MM-DD). */
  policyDate: string;
  /** Shown on the status page and as a banner, e.g. "Maintenance Sunday 2–3 AM CT". Empty = none. */
  statusNote: string;
};

export const DEFAULT_SITE: SiteSettings = {
  brandName: "OnePMS",
  legalName: "",
  address: "",
  contactEmail: "",
  privacyEmail: "",
  phone: "",
  governingState: "",
  pricingHeadline: "One monthly price per hotel",
  pricingDetail: "Ask us for your hotel's price. You see the exact monthly amount before you create your account, and there are no setup or hidden fees.",
  refundFirstDays: 0,
  policyDate: "2026-10-01",
  statusNote: "",
};

export async function siteSettings(db: Db): Promise<SiteSettings> {
  const [row] = await db.select().from(s.platformSettings).where(eq(s.platformSettings.id, "main"));
  return { ...DEFAULT_SITE, ...((row?.data as { site?: Partial<SiteSettings> } | undefined)?.site ?? {}) };
}
async function saveSiteSettings(db: Db, site: SiteSettings) {
  const [row] = await db.select().from(s.platformSettings).where(eq(s.platformSettings.id, "main"));
  const data = { ...((row?.data as object) ?? {}), site };
  await db.insert(s.platformSettings).values({ id: "main", data, updatedAt: new Date() })
    .onConflictDoUpdate({ target: s.platformSettings.id, set: { data, updatedAt: new Date() } });
}

export const CONTACT_TOPICS = ["sales", "support", "billing", "legal", "other"] as const;
export const PRIVACY_TOPICS = ["access", "export", "correct", "delete", "opt_out", "other"] as const;
const TOPIC_LABEL: Record<string, string> = {
  sales: "Sales / demo", support: "Help with OnePMS", billing: "Billing", legal: "Legal / copyright", other: "Other",
  access: "See my data", export: "Download my data", correct: "Correct my data", delete: "Delete my data", opt_out: "Stop marketing email",
};
/** US state laws (CCPA/CPRA and others) allow 45 days and GDPR one month; we aim for 30 so both are met. */
const PRIVACY_DUE_DAYS = 30;

const Id = z.object({ id: z.uuid() });

export const publicSiteRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  app.get("/public/site", async (_req, reply) => {
    reply.header("cache-control", "no-cache");
    return siteSettings(db);
  });

  const hits = new Map<string, number[]>();
  const limit = (key: string, max: number, windowMs: number) => {
    const now = Date.now();
    const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (list.length >= max) throw new HttpError(429, "Too many messages from this connection. Please try again in an hour.");
    list.push(now); hits.set(key, list);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  };

  /** Contact form and privacy requests. A hidden "website" field catches simple bots. */
  app.post("/public/requests", { bodyLimit: 64 * 1024 }, async (req) => {
    const b = z.object({
      kind: z.enum(["contact", "privacy"]),
      topic: z.string().trim().max(20),
      name: z.string().trim().min(1, "Enter your name").max(100),
      email: z.email("Enter a valid email").max(200),
      phone: z.string().trim().max(40).optional().default(""),
      hotelName: z.string().trim().max(120).optional().default(""),
      message: z.string().trim().min(5, "Tell us a little more").max(4000),
      website: z.string().max(200).optional().default(""),
      consent: z.literal(true, "Please agree so we can use your details to answer you"),
      captchaToken: z.string().max(4096).optional(),
    }).parse(req.body);
    const topics: readonly string[] = b.kind === "contact" ? CONTACT_TOPICS : PRIVACY_TOPICS;
    await requireCaptcha(ctx.captcha, b.captchaToken, req.ip);
    if (!topics.includes(b.topic)) throw new HttpError(400, "Pick what your message is about.");
    // Bots fill in every field; people never see this one. Pretend it worked.
    if (b.website) return { ok: true, reference: "R-" + Math.random().toString(36).slice(2, 8).toUpperCase() };
    limit(req.ip, 5, 3600_000);
    const dueAt = b.kind === "privacy" ? new Date(Date.now() + PRIVACY_DUE_DAYS * 86_400_000) : null;
    const [row] = await db.insert(s.publicRequests).values({
      kind: b.kind, topic: b.topic, name: b.name, email: b.email.toLowerCase(), phone: b.phone || null, hotelName: b.hotelName || null,
      message: b.message, dueAt, ipAddress: req.ip,
    }).returning({ id: s.publicRequests.id });
    const reference = `R-${row!.id.slice(0, 8).toUpperCase()}`;
    await writeAudit(db, { propertyId: null, actorUserId: null, actorSystem: "website", action: `platform.public_${b.kind}_request`, subjectType: "public_request", subjectId: row!.id, after: { topic: b.topic }, ipAddress: req.ip });
    const what = b.kind === "privacy" ? "Privacy request" : "Website message";
    await send(ctx.platformMailer, req.log, await superAdminEmails(db), `${what}: ${TOPIC_LABEL[b.topic]} from ${b.name}`,
      mail(what, [
        `<b>${esc(b.name)}</b> (${esc(b.email)}${b.phone ? `, ${esc(b.phone)}` : ""})${b.hotelName ? ` at <b>${esc(b.hotelName)}</b>` : ""}`,
        `About: <b>${esc(TOPIC_LABEL[b.topic] ?? b.topic)}</b> · Reference ${reference}`,
        esc(b.message).replace(/\n/g, "<br>"),
        dueAt ? `⚠️ Privacy requests must be answered by <b>${dueAt.toISOString().slice(0, 10)}</b>. Check the person is who they say (reply from the email on their account) before sharing or deleting anything.` : "",
        "Answer it, then mark it done in Super Admin → Website.",
      ].filter(Boolean), [], "OnePMS website"), `public-${row!.id}`);
    return { ok: true, reference };
  });

  // ================================================================ Super Admin

  app.get("/platform/site", async (req) => {
    requireSuperAdmin(req);
    return siteSettings(db);
  });
  app.put("/platform/site", async (req) => {
    const auth = requireSuperAdmin(req);
    const t = (max: number) => z.string().trim().max(max).default("");
    const b = z.object({
      brandName: z.string().trim().min(1).max(40).default("OnePMS"), legalName: t(120), address: t(300),
      contactEmail: z.union([z.literal(""), z.email()]).default(""), privacyEmail: z.union([z.literal(""), z.email()]).default(""),
      phone: t(40), governingState: t(40), pricingHeadline: t(120), pricingDetail: t(600),
      refundFirstDays: z.number().int().min(0).max(90).default(0),
      policyDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Policy date must be YYYY-MM-DD"), statusNote: t(300),
    }).strict().parse(req.body);
    const before = await siteSettings(db);
    await saveSiteSettings(db, b);
    await writeAudit(db, { propertyId: null, actorUserId: auth.user.id, action: "platform.site_settings_changed", subjectType: "platform", subjectId: "site", before, after: b, ipAddress: req.ip });
    return b;
  });

  app.get("/platform/requests", async (req) => {
    requireSuperAdmin(req);
    const rows = await db.select().from(s.publicRequests).orderBy(sql`case when ${s.publicRequests.status} in ('open','in_progress') then 0 else 1 end`, desc(s.publicRequests.createdAt)).limit(500);
    return { rows: rows.map(({ ipAddress: _ip, ...r }) => r), open: rows.filter((r) => r.status === "open" || r.status === "in_progress").length };
  });
  app.patch("/platform/requests/:id", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ status: z.enum(["open", "in_progress", "done", "rejected"]), adminNote: z.string().trim().max(2000).nullable().default(null) }).parse(req.body);
    const [row] = await db.update(s.publicRequests).set({ status: b.status, adminNote: b.adminNote, handledBy: auth.user.id, handledAt: new Date() }).where(eq(s.publicRequests.id, id)).returning({ id: s.publicRequests.id });
    if (!row) throw new HttpError(404, "Request not found");
    await writeAudit(db, { propertyId: null, actorUserId: auth.user.id, action: "platform.public_request_updated", subjectType: "public_request", subjectId: id, after: b, ipAddress: req.ip });
    return { ok: true };
  });
};
