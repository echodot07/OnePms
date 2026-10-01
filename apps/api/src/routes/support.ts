/**
 * Support: hotel staff write to the OnePMS operator (name, email, what they
 * need, and a screenshot if they have one). The Super Admins get an email
 * and see every request in Super Admin → Support, where they answer or close it.
 */
import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, requireAuth, requireSuperAdmin, requireUser } from "../auth.js";
import { writeAudit } from "../audit.js";
import { ScreenshotBody, imageHeaders, readImage } from "../domain/images.js";
import { esc, mail, send, superAdminEmails } from "../domain/billing.js";

export const SUPPORT_TOPICS = ["question", "problem", "billing", "feature", "other"] as const;
const TOPIC_LABEL: Record<(typeof SUPPORT_TOPICS)[number], string> = { question: "Question", problem: "Something isn't working", billing: "Billing / subscription", feature: "Feature idea", other: "Other" };
const Id = z.object({ id: z.uuid() });

/** Everything but the screenshot bytes (those have their own address). */
const cols = {
  id: s.supportRequests.id, firstName: s.supportRequests.firstName, lastName: s.supportRequests.lastName, email: s.supportRequests.email,
  phone: s.supportRequests.phone, topic: s.supportRequests.topic, reason: s.supportRequests.reason, page: s.supportRequests.page,
  status: s.supportRequests.status, adminNote: s.supportRequests.adminNote, handledAt: s.supportRequests.handledAt, createdAt: s.supportRequests.createdAt,
  hasScreenshot: sql<boolean>`${s.supportRequests.screenshot} is not null`,
  replies: sql<number>`(select count(*)::int from support_messages m where m.request_id = "support_requests"."id")`,
};

export const supportRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  app.post("/support", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      firstName: z.string().trim().min(1, "Enter your first name").max(60),
      lastName: z.string().trim().min(1, "Enter your last name").max(60),
      email: z.email("Enter a valid email").max(200),
      phone: z.string().trim().max(40).nullable().default(null),
      topic: z.enum(SUPPORT_TOPICS).default("question"),
      reason: z.string().trim().min(5, "Tell us a little more about what you need").max(4000),
      page: z.string().trim().max(200).nullable().default(null),
      screenshot: ScreenshotBody.nullable().default(null),
    }).parse(req.body);
    // Keep the inbox usable: at most 5 requests per person per hour.
    const [recent] = await db.select({ n: sql<number>`count(*)::int` }).from(s.supportRequests)
      .where(and(eq(s.supportRequests.userId, auth.user.id), gt(s.supportRequests.createdAt, new Date(Date.now() - 3600_000))));
    if (recent!.n >= 5) throw new HttpError(429, "You've sent 5 requests in the last hour. We'll get back to you; try again later if it's urgent.");
    const shot = b.screenshot ? readImage(b.screenshot) : null;
    const [prop] = await db.select({ name: s.properties.name, code: s.properties.code, orgId: s.properties.organizationId }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const [row] = await db.insert(s.supportRequests).values({
      organizationId: prop?.orgId ?? null, propertyId: auth.propertyId, userId: auth.user.id,
      firstName: b.firstName, lastName: b.lastName, email: b.email.toLowerCase(), phone: b.phone || null, topic: b.topic, reason: b.reason, page: b.page || null,
      screenshot: shot?.data ?? null, screenshotContentType: shot?.contentType ?? null,
    }).returning({ id: s.supportRequests.id });
    await writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "support.requested", subjectType: "support_request", subjectId: row!.id,
      after: { topic: b.topic, screenshot: !!shot }, ipAddress: req.ip });
    await send(ctx.platformMailer, req.log, await superAdminEmails(db), `Support: ${TOPIC_LABEL[b.topic]} from ${prop?.name ?? "a hotel"}`,
      mail("New support request", [
        `<b>${esc(b.firstName)} ${esc(b.lastName)}</b> (${esc(b.email)}${b.phone ? `, ${esc(b.phone)}` : ""}) at <b>${esc(prop?.name ?? "")}</b> ${prop?.code ? `(${esc(prop.code)})` : ""}`,
        `Topic: <b>${esc(TOPIC_LABEL[b.topic])}</b>${b.page ? ` · on the ${esc(b.page)} page` : ""}`,
        esc(b.reason).replace(/\n/g, "<br>"),
        shot ? "A screenshot is attached in OnePMS: Super Admin → Support." : "",
        `Reply to ${esc(b.email)}, then mark it answered in Super Admin → Support.`,
      ].filter(Boolean), [], "OnePMS support"), `support-${row!.id}`);
    return { ok: true, id: row!.id };
  });

  /** The person's own requests, newest first. */
  app.get("/support/mine", async (req) => {
    const auth = requireAuth(req);
    return db.select(cols).from(s.supportRequests).where(eq(s.supportRequests.userId, auth.user.id)).orderBy(desc(s.supportRequests.createdAt)).limit(50);
  });

  /** A screenshot: its sender, or a Super Admin. */
  app.get("/support/:id/screenshot", async (req, reply) => {
    const u = requireUser(req);
    const { id } = Id.parse(req.params);
    const [r] = await db.select({ img: s.supportRequests.screenshot, type: s.supportRequests.screenshotContentType, userId: s.supportRequests.userId }).from(s.supportRequests).where(eq(s.supportRequests.id, id));
    if (!r || (!u.superAdmin && r.userId !== u.user.id) || !r.img || !r.type) throw new HttpError(404, "No screenshot");
    return reply.headers(imageHeaders(r.type)).send(r.img);
  });

  // ---------------------------------------------------------------- One request and its conversation
  /** The sender (hotel side) or a Super Admin. */
  const load = async (u: ReturnType<typeof requireUser>, id: string) => {
    const [r] = await db.select({ ...cols, userId: s.supportRequests.userId, propertyId: s.supportRequests.propertyId, hotel: s.properties.name, hotelCode: s.properties.code })
      .from(s.supportRequests).leftJoin(s.properties, eq(s.properties.id, s.supportRequests.propertyId)).where(eq(s.supportRequests.id, id));
    if (!r || (!u.superAdmin && r.userId !== u.user.id)) throw new HttpError(404, "Request not found");
    return r;
  };

  app.get("/support/:id", async (req) => {
    const u = requireUser(req);
    const { id } = Id.parse(req.params);
    const { userId: _u, propertyId: _p, ...r } = await load(u, id);
    const messages = await db.select({ id: s.supportMessages.id, fromSupport: s.supportMessages.fromSupport, authorName: s.supportMessages.authorName, body: s.supportMessages.body, createdAt: s.supportMessages.createdAt })
      .from(s.supportMessages).where(eq(s.supportMessages.requestId, id)).orderBy(asc(s.supportMessages.createdAt));
    return { ...r, messages };
  });

  /** A reply. From the OnePMS team: marked answered and emailed to the hotel. From the hotel: reopened and emailed to the team. */
  app.post("/support/:id/messages", async (req) => {
    const u = requireUser(req);
    const { id } = Id.parse(req.params);
    const { body } = z.object({ body: z.string().trim().min(1, "Write a reply first").max(4000) }).parse(req.body);
    const r = await load(u, id);
    const fromSupport = !!u.superAdmin;
    if (!fromSupport && r.status === "closed") throw new HttpError(409, "This request is closed. Send a new one from the Support page.");
    const status = fromSupport ? "answered" : "open";
    await db.transaction(async (tx) => {
      await tx.insert(s.supportMessages).values({ requestId: id, fromSupport, userId: u.user.id, authorName: fromSupport ? "OnePMS support" : u.user.displayName, body });
      await tx.update(s.supportRequests).set({ status, ...(fromSupport ? { handledBy: u.user.id, handledAt: new Date() } : {}) }).where(eq(s.supportRequests.id, id));
      await writeAudit(tx, { propertyId: r.propertyId, actorUserId: u.user.id, action: fromSupport ? "support.replied" : "support.user_replied", subjectType: "support_request", subjectId: id, after: { status }, ipAddress: req.ip });
    });
    const text = esc(body).replace(/\n/g, "<br>");
    if (fromSupport) {
      await send(ctx.platformMailer, req.log, [r.email], "OnePMS support replied to your request",
        mail("OnePMS support replied", [`Hi ${esc(r.firstName)},`, text, `Your request: “${esc(r.reason.slice(0, 200))}${r.reason.length > 200 ? "…" : ""}”`, "Open OnePMS → Support to read it or reply."], [], "OnePMS support"), `support-reply-${id}-${Date.now()}`);
    } else {
      await send(ctx.platformMailer, req.log, await superAdminEmails(db), `Support reply from ${r.firstName} ${r.lastName} (${r.hotel ?? "a hotel"})`,
        mail("A hotel replied to a support request", [`<b>${esc(r.firstName)} ${esc(r.lastName)}</b> at <b>${esc(r.hotel ?? "")}</b>:`, text, "Open Super Admin → Support to answer."], [], "OnePMS support"), `support-userreply-${id}-${Date.now()}`);
    }
    return { ok: true, status };
  });

  // ---------------------------------------------------------------- Super Admin
  app.get("/platform/support", async (req) => {
    requireSuperAdmin(req);
    const { status } = z.object({ status: z.enum(["open", "answered", "closed", "all"]).default("all") }).parse(req.query);
    const rows = await db.select({ ...cols, hotel: s.properties.name, hotelCode: s.properties.code }).from(s.supportRequests)
      .leftJoin(s.properties, eq(s.properties.id, s.supportRequests.propertyId))
      .where(status === "all" ? undefined : eq(s.supportRequests.status, status))
      .orderBy(sql`${s.supportRequests.status} = 'open' desc`, desc(s.supportRequests.createdAt)).limit(500);
    const [open] = await db.select({ n: sql<number>`count(*)::int` }).from(s.supportRequests).where(eq(s.supportRequests.status, "open"));
    return { open: open?.n ?? 0, rows };
  });

  app.patch("/platform/support/:id", async (req) => {
    const auth = requireSuperAdmin(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ status: z.enum(["open", "answered", "closed"]).optional(), adminNote: z.string().trim().max(2000).nullable().optional() }).parse(req.body);
    const [row] = await db.update(s.supportRequests).set({ ...b, handledBy: auth.user.id, handledAt: new Date() }).where(eq(s.supportRequests.id, id)).returning({ id: s.supportRequests.id, propertyId: s.supportRequests.propertyId });
    if (!row) throw new HttpError(404, "Request not found");
    await writeAudit(db, { propertyId: row.propertyId, actorUserId: auth.user.id, action: "support.updated", subjectType: "support_request", subjectId: id, after: b, ipAddress: req.ip });
    return { ok: true };
  });
};
