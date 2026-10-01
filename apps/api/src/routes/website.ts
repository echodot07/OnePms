/**
 * Hotel website + booking engine.
 *
 * Hotel side (Settings → Website & booking engine, needs settings.property):
 *   content, photos, room descriptions, booking rules, publish.
 * Public side (no sign-in), at /h/<slug> with /api/public/hotels/<slug>/…:
 *   hotel info, photos, live availability with prices and taxes, and booking.
 *   A card is saved with Shift4 (sandbox) when the hotel requires it: the
 *   guest's browser turns the card into a token with Shift4.js, so the card
 *   number never reaches OnePMS.
 */
import { escHtml, renderEmail } from "../emailTheme.js";
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { addDays, nightsBetween } from "../domain/dates.js";
import { availability, nightlyRates, restrictionProblems, withTax } from "../domain/stay.js";
import { createReservation } from "./reservations.js";
import type { AuthContext } from "../auth.js";
import { saveCardFromToken, sandboxPublicKey } from "../integrations/shift4/sandbox/service.js";
import type { Transport } from "../integrations/shift4/client.js";

const IMG_MAX = 3 * 1024 * 1024;
const IMG_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const slugOf = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "hotel";

const SiteBody = z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "Web address: 2–41 lowercase letters, numbers or dashes"),
  published: z.boolean(),
  headline: z.string().trim().max(120).nullable(),
  about: z.string().trim().max(4000).nullable(),
  phone: z.string().trim().max(40).nullable(),
  email: z.union([z.literal(""), z.email()]).nullable().transform((v) => v || null),
  address: z.string().trim().max(300).nullable(),
  amenities: z.array(z.string().trim().min(1).max(60)).max(40),
  policies: z.string().trim().max(4000).nullable(),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  heroImageId: z.uuid().nullable(),
  roomTypes: z.record(z.string(), z.object({ description: z.string().trim().max(1000).nullable().optional(), imageId: z.uuid().nullable().optional(), hidden: z.boolean().optional() })),
  bookingEnabled: z.boolean(),
  cardRequired: z.boolean(),
  ratePlanIds: z.array(z.uuid()).max(10),
  minLeadDays: z.number().int().min(0).max(60),
  maxNights: z.number().int().min(1).max(60),
  maxAdults: z.number().int().min(1).max(12),
}).partial();

export async function websiteFor(db: Db, propertyId: string) {
  const [row] = await db.select().from(s.propertyWebsites).where(eq(s.propertyWebsites.propertyId, propertyId));
  if (row) return row;
  const [p] = await db.select().from(s.properties).where(eq(s.properties.id, propertyId));
  // Unique web address from the hotel's name; numbered if taken.
  let slug = slugOf(p!.name), n = 1;
  while ((await db.select({ id: s.propertyWebsites.propertyId }).from(s.propertyWebsites).where(eq(s.propertyWebsites.slug, slug))).length) slug = `${slugOf(p!.name).slice(0, 36)}-${++n}`;
  await db.insert(s.propertyWebsites).values({ propertyId, slug }).onConflictDoNothing();
  const [again] = await db.select().from(s.propertyWebsites).where(eq(s.propertyWebsites.propertyId, propertyId));
  return again!;
}

export const websiteRoutes = (ctx: Ctx, shift4Transport?: Transport): FastifyPluginAsync => async (app) => {
  const { db } = ctx;

  // ================================================================ Hotel side
  app.get("/website", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const site = await websiteFor(db, auth.propertyId);
    const images = await db.select({ id: s.websiteImages.id, caption: s.websiteImages.caption, bytes: s.websiteImages.bytes, inGallery: s.websiteImages.inGallery, sortOrder: s.websiteImages.sortOrder })
      .from(s.websiteImages).where(eq(s.websiteImages.propertyId, auth.propertyId)).orderBy(asc(s.websiteImages.sortOrder), asc(s.websiteImages.createdAt));
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name, maxOccupancy: s.roomTypes.maxOccupancy }).from(s.roomTypes)
      .where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true))).orderBy(asc(s.roomTypes.sortOrder));
    const plans = await db.select({ id: s.ratePlans.id, code: s.ratePlans.code, name: s.ratePlans.name }).from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, auth.propertyId), eq(s.ratePlans.isActive, true))).orderBy(asc(s.ratePlans.code));
    const pk = await sandboxPublicKey(db, ctx.secrets, auth.propertyId);
    return { site, images, roomTypes: types, ratePlans: plans, cardReady: !!pk, url: `/h/${site.slug}` };
  });

  app.put("/website", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const b = SiteBody.parse(req.body);
    const before = await websiteFor(db, auth.propertyId);
    if (b.slug && b.slug !== before.slug) {
      const [taken] = await db.select({ id: s.propertyWebsites.propertyId }).from(s.propertyWebsites).where(eq(s.propertyWebsites.slug, b.slug));
      if (taken) throw new HttpError(409, "That web address is taken. Try another.");
    }
    if (b.ratePlanIds?.length) {
      const ok = await db.select({ id: s.ratePlans.id }).from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, auth.propertyId), inArray(s.ratePlans.id, b.ratePlanIds)));
      if (ok.length !== b.ratePlanIds.length) throw new HttpError(400, "Unknown rate code");
    }
    const [row] = await db.update(s.propertyWebsites).set({ ...b, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.propertyWebsites.propertyId, auth.propertyId)).returning();
    await writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "website.updated", subjectType: "website", subjectId: auth.propertyId,
      before: { slug: before.slug, published: before.published, bookingEnabled: before.bookingEnabled, cardRequired: before.cardRequired },
      after: { slug: row!.slug, published: row!.published, bookingEnabled: row!.bookingEnabled, cardRequired: row!.cardRequired }, ipAddress: req.ip });
    return row;
  });

  /** Upload a photo as base64 (JPEG, PNG or WebP, up to 3 MB). */
  app.post("/website/images", { preHandler: can("settings.property"), bodyLimit: 5 * 1024 * 1024 }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ contentType: z.enum(IMG_TYPES), dataBase64: z.string().min(10), caption: z.string().trim().max(120).nullable().optional(), inGallery: z.boolean().default(true) }).parse(req.body);
    const data = Buffer.from(b.dataBase64, "base64");
    if (data.length > IMG_MAX) throw new HttpError(400, "Photos can be up to 3 MB. Make it smaller and try again.");
    const sig = data.subarray(0, 12);
    const real = sig[0] === 0xff && sig[1] === 0xd8 ? "image/jpeg" : sig.subarray(1, 4).toString() === "PNG" ? "image/png" : sig.subarray(0, 4).toString() === "RIFF" && sig.subarray(8, 12).toString() === "WEBP" ? "image/webp" : null;
    if (real !== b.contentType) throw new HttpError(400, "That file isn't a JPEG, PNG or WebP photo.");
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(s.websiteImages).where(eq(s.websiteImages.propertyId, auth.propertyId)) as [{ n: number }];
    if (n >= 30) throw new HttpError(400, "Up to 30 photos. Delete some first.");
    const [row] = await db.insert(s.websiteImages).values({ propertyId: auth.propertyId, contentType: b.contentType, data, bytes: data.length, caption: b.caption ?? null, inGallery: b.inGallery, sortOrder: n, createdBy: auth.user.id })
      .returning({ id: s.websiteImages.id });
    return { id: row!.id };
  });

  app.patch("/website/images/:id", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({ caption: z.string().trim().max(120).nullable().optional(), inGallery: z.boolean().optional(), sortOrder: z.number().int().min(0).max(1000).optional() }).parse(req.body);
    const [row] = await db.update(s.websiteImages).set(b).where(and(eq(s.websiteImages.id, id), eq(s.websiteImages.propertyId, auth.propertyId))).returning({ id: s.websiteImages.id });
    if (!row) throw new HttpError(404, "Photo not found");
    return { ok: true };
  });

  app.delete("/website/images/:id", { preHandler: can("settings.property") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    await db.delete(s.websiteImages).where(and(eq(s.websiteImages.id, id), eq(s.websiteImages.propertyId, auth.propertyId)));
    return { ok: true };
  });

  // ================================================================ Public side
  const publicSite = async (slug: string, opts: { preview?: boolean } = {}) => {
    const [site] = await db.select().from(s.propertyWebsites).where(eq(s.propertyWebsites.slug, slug.toLowerCase()));
    if (!site || (!site.published && !opts.preview)) throw new HttpError(404, "This hotel's page isn't available.");
    const [prop] = await db.select({ p: s.properties, orgStatus: s.organizations.status }).from(s.properties)
      .innerJoin(s.organizations, eq(s.organizations.id, s.properties.organizationId)).where(eq(s.properties.id, site.propertyId));
    if (!prop || prop.orgStatus !== "active") throw new HttpError(404, "This hotel's page isn't available.");
    return { site, prop: prop.p };
  };
  const hits = new Map<string, number[]>();
  const limit = (key: string, max: number, windowMs: number) => {
    const now = Date.now();
    const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (list.length >= max) throw new HttpError(429, "Too many tries. Please wait a few minutes.");
    list.push(now); hits.set(key, list);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  };
  const imgUrl = (slug: string, id: string | null | undefined) => (id ? `/api/public/hotels/${slug}/images/${id}` : null);

  app.get("/public/hotels/:slug", { logLevel: "warn" }, async (req) => {
    const { slug } = z.object({ slug: z.string().max(60) }).parse(req.params);
    const { site, prop } = await publicSite(slug);
    const types = await db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name, maxOccupancy: s.roomTypes.maxOccupancy, isAccessible: s.roomTypes.isAccessible })
      .from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, prop.id), eq(s.roomTypes.isActive, true))).orderBy(asc(s.roomTypes.sortOrder));
    const rt = site.roomTypes as Record<string, { description?: string | null; imageId?: string | null; hidden?: boolean }>;
    const gallery = await db.select({ id: s.websiteImages.id, caption: s.websiteImages.caption }).from(s.websiteImages)
      .where(and(eq(s.websiteImages.propertyId, prop.id), eq(s.websiteImages.inGallery, true))).orderBy(asc(s.websiteImages.sortOrder), asc(s.websiteImages.createdAt));
    const pk = site.cardRequired ? await sandboxPublicKey(db, ctx.secrets, prop.id) : null;
    const bd = await businessDate(ctx, prop.id, prop.timezone);
    return {
      name: prop.name, city: prop.city, region: prop.region, timezone: prop.timezone, checkInTime: prop.checkInTime, checkOutTime: prop.checkOutTime,
      headline: site.headline, about: site.about, phone: site.phone, email: site.email, address: site.address, amenities: site.amenities, policies: site.policies,
      accentColor: site.accentColor, hero: imgUrl(site.slug, site.heroImageId), gallery: gallery.map((g) => ({ url: imgUrl(site.slug, g.id), caption: g.caption })),
      roomTypes: types.filter((t) => !rt[t.id]?.hidden).map((t) => ({ ...t, description: rt[t.id]?.description ?? null, image: imgUrl(site.slug, rt[t.id]?.imageId) })),
      booking: {
        enabled: site.bookingEnabled && (!site.cardRequired || !!pk), cardRequired: site.cardRequired, shift4PublicKey: pk,
        firstArrival: addDays(bd, site.minLeadDays), maxNights: site.maxNights, maxAdults: site.maxAdults,
        unavailableReason: !site.bookingEnabled ? "Online booking is off. Please call the hotel." : site.cardRequired && !pk ? "Online booking isn't set up yet. Please call the hotel." : null,
      },
    };
  });

  app.get("/public/hotels/:slug/images/:id", { logLevel: "warn" }, async (req, reply) => {
    const { slug, id } = z.object({ slug: z.string().max(60), id: z.uuid() }).parse(req.params);
    const [site] = await db.select({ propertyId: s.propertyWebsites.propertyId, published: s.propertyWebsites.published }).from(s.propertyWebsites).where(eq(s.propertyWebsites.slug, slug.toLowerCase()));
    if (!site) throw new HttpError(404, "Not found");
    const [img] = await db.select().from(s.websiteImages).where(and(eq(s.websiteImages.id, id), eq(s.websiteImages.propertyId, site.propertyId)));
    if (!img) throw new HttpError(404, "Not found");
    return reply.header("content-type", img.contentType).header("cache-control", "public, max-age=86400").header("x-content-type-options", "nosniff").send(Buffer.from(img.data));
  });

  /** Rooms and prices for the dates (only what's really bookable online). */
  const quote = async (site: typeof s.propertyWebsites.$inferSelect, prop: typeof s.properties.$inferSelect, arrival: string, departure: string, adults: number, children: number) => {
    const bd = await businessDate(ctx, prop.id, prop.timezone);
    const nights = nightsBetween(arrival, departure);
    if (!nights.length) throw new HttpError(400, "Check-out must be after check-in.");
    if (arrival < addDays(bd, site.minLeadDays)) throw new HttpError(400, site.minLeadDays ? `Book at least ${site.minLeadDays} day${site.minLeadDays === 1 ? "" : "s"} ahead.` : "Check-in can't be in the past.");
    if (arrival > addDays(bd, 500)) throw new HttpError(400, "That's too far ahead to book online.");
    if (nights.length > site.maxNights) throw new HttpError(400, `Online stays are up to ${site.maxNights} nights. Call the hotel for longer stays.`);
    if (adults > site.maxAdults) throw new HttpError(400, `Up to ${site.maxAdults} adults per room online.`);
    const plans = await db.select().from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, prop.id), eq(s.ratePlans.isActive, true)));
    const allowed = (site.ratePlanIds as string[]).length ? plans.filter((p) => (site.ratePlanIds as string[]).includes(p.id)) : plans.filter((p) => p.code === "BAR");
    const rt = site.roomTypes as Record<string, { hidden?: boolean }>;
    const types = (await availability(db, prop.id, arrival, departure)).filter((t) => !rt[t.id]?.hidden && t.maxOccupancy >= adults + children && t.available > 0);
    const out = [];
    for (const t of types) {
      let best: any = null;
      for (const plan of allowed) {
        if ((plan.minNights ?? 1) > nights.length || (plan.maxNights != null && plan.maxNights < nights.length)) continue;
        if ((await restrictionProblems(db, prop.id, t.id, plan.id, arrival, departure)).length) continue;
        const rates = await nightlyRates(db, prop.id, t.id, nights, plan.id).catch(() => null);
        if (!rates || rates.some((r) => !(r.rateCents > 0))) continue;
        const taxed = await withTax(db, prop.id, rates);
        const room = taxed.reduce((a, n) => a + n.rateCents, 0), tax = taxed.reduce((a, n) => a + n.taxCents, 0);
        if (!best || room + tax < best.totalCents) best = { ratePlanId: plan.id, rateCode: plan.code, rateName: plan.name, roomCents: room, taxCents: tax, totalCents: room + tax, nightly: taxed.map((n) => ({ date: n.date, cents: n.rateCents })) };
      }
      if (best) out.push({ roomTypeId: t.id, code: t.code, name: t.name, left: Math.min(t.available, 5), ...best });
    }
    return { nights: nights.length, rooms: out.sort((a, b) => a.totalCents - b.totalCents) };
  };

  app.get("/public/hotels/:slug/availability", { logLevel: "warn" }, async (req) => {
    const { slug } = z.object({ slug: z.string().max(60) }).parse(req.params);
    const q = z.object({ arrival: z.iso.date(), departure: z.iso.date(), adults: z.coerce.number().int().min(1).max(12).default(2), children: z.coerce.number().int().min(0).max(12).default(0) }).parse(req.query);
    limit(`q:${req.ip}`, 120, 60_000);
    const { site, prop } = await publicSite(slug);
    if (!site.bookingEnabled) throw new HttpError(409, "Online booking is off. Please call the hotel.");
    return quote(site, prop, q.arrival, q.departure, q.adults, q.children);
  });

  app.post("/public/hotels/:slug/book", { logLevel: "warn" }, async (req) => {
    const { slug } = z.object({ slug: z.string().max(60) }).parse(req.params);
    const b = z.object({
      arrival: z.iso.date(), departure: z.iso.date(), roomTypeId: z.uuid(), ratePlanId: z.uuid(),
      adults: z.number().int().min(1).max(12), children: z.number().int().min(0).max(12).default(0),
      guest: z.object({ firstName: z.string().trim().min(1).max(60), lastName: z.string().trim().min(1).max(60), email: z.email().max(200), phone: z.string().trim().min(7).max(30) }),
      specialRequests: z.string().trim().max(1000).optional(),
      /** Shift4.js token id from the guest's browser. */
      cardToken: z.string().trim().regex(/^[A-Za-z0-9_]{6,120}$/).optional(),
      /** Total the guest saw; booking stops if the price changed. */
      expectedTotalCents: z.number().int().min(0),
      acceptPolicies: z.literal(true),
    }).parse(req.body);
    limit(`b:${req.ip}`, 8, 10 * 60_000);
    const { site, prop } = await publicSite(slug);
    if (!site.bookingEnabled) throw new HttpError(409, "Online booking is off. Please call the hotel.");
    if (site.cardRequired && !b.cardToken) throw new HttpError(400, "Enter a card to guarantee the booking.");
    // Price and room checked again right now; the guest must see any change before paying.
    const q = await quote(site, prop, b.arrival, b.departure, b.adults, b.children);
    const room = q.rooms.find((r) => r.roomTypeId === b.roomTypeId);
    if (!room) throw new HttpError(409, "Sorry, that room was just booked. Please pick another.");
    if (room.ratePlanId !== b.ratePlanId || room.totalCents !== b.expectedTotalCents) throw new HttpError(409, "The price changed. Please check the new price and book again.");

    const actor = await webActor(db, prop.id);
    let saved: Awaited<ReturnType<typeof saveCardFromToken>> | null = null;
    if (site.cardRequired) {
      saved = await saveCardFromToken({ db, secrets: ctx.secrets, propertyId: prop.id, userId: null, fake: false, ...(shift4Transport ? { transport: shift4Transport } : {}), system: "Booking engine" },
        { tokenId: b.cardToken!, email: b.guest.email, requestKey: `web-${b.cardToken}` });
      if (!saved.ok) throw new HttpError(402, "The card couldn't be saved. Check the card details or use another card.");
    }
    const bd = await businessDate(ctx, prop.id, prop.timezone);
    // Staff-only reasons (e.g. a do-not-rent match) are never shown to the public.
    const res = await createReservation(db, actor, bd, {
      guest: { firstName: b.guest.firstName, lastName: b.guest.lastName, email: b.guest.email, phone: b.guest.phone },
      arrivalDate: b.arrival, departureDate: b.departure, roomTypeId: b.roomTypeId, ratePlanId: b.ratePlanId,
      adults: b.adults, children: b.children, childrenUnder: 0, channel: "direct", sourceCode: "WEB",
      guaranteeType: saved?.ok ? "CC" : null, specialRequests: b.specialRequests || null,
      comments: saved?.ok ? `Booked online. Card saved with Shift4 (sandbox) ${saved.txn.cardBrand ?? "card"} ••••${saved.txn.cardLast4 ?? ""}.` : "Booked online.",
    } as any, { ip: req.ip }).catch((e: any) => {
      req.log.warn({ err: e?.message, slug }, "web booking refused");
      if (e instanceof HttpError && /Sold out/.test(e.message)) throw new HttpError(409, "Sorry, that room was just booked. Please pick another.");
      throw new HttpError(409, "We couldn't complete this booking online. Please call the hotel.");
    });
    if (saved?.ok) await db.update(s.shift4SandboxTransactions).set({ reservationId: res.id }).where(eq(s.shift4SandboxTransactions.id, saved.txn.id));
    await db.insert(s.notifications).values({ propertyId: prop.id, audiencePermission: "reservation.view", severity: "info", title: `New web booking ${res.confirmationNumber}`,
      body: `${b.guest.firstName} ${b.guest.lastName}, ${b.arrival} → ${b.departure}, ${room.code}`, linkPath: `#/reservations/${res.id}` });
    if (ctx.platformMailer) {
      const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
      const nights = `${q.nights} night${q.nights === 1 ? "" : "s"}`;
      const body = renderEmail({
        preheader: `Confirmation ${res.confirmationNumber} · ${b.arrival} to ${b.departure}`,
        badge: { text: "Booking confirmed", tone: "green" },
        title: `See you soon at ${prop.name}`,
        html: [`Hi ${escHtml(b.guest.firstName)}, your booking is confirmed. Show this email or your confirmation number at check-in.`],
        hero: { label: "Confirmation number", value: res.confirmationNumber, sub: `${room.name} · ${nights}` },
        rowsTitle: "Your stay",
        rows: [
          ["Check-in", `${b.arrival} · from ${prop.checkInTime ?? "3:00 PM"}`],
          ["Check-out", `${b.departure} · by ${prop.checkOutTime ?? "11:00 AM"}`],
          ["Room", room.name],
          [`Room (${nights})`, usd(room.roomCents)],
          ["Tax", usd(room.taxCents)],
          ["Total", usd(room.totalCents)],
        ],
        note: site.phone ? `Questions or changes? Call the hotel at <b>${escHtml(site.phone)}</b>.` : "Questions or changes? Contact the hotel directly.",
        footer: prop.name,
      });
      await ctx.platformMailer.send({ to: [b.guest.email], subject: `Booking confirmed: ${prop.name} #${res.confirmationNumber}`, ...body }, `web-booking-${res.id}`).catch((e) => req.log.warn(e, "booking email failed"));
    }
    return { confirmationNumber: res.confirmationNumber, hotel: prop.name, arrival: b.arrival, departure: b.departure, room: room.name, totalCents: room.totalCents, cardSaved: !!saved?.ok };
  });
};

/** Web bookings act as their own OnePMS user ("Booking engine"), which can't sign in. */
async function webActor(db: Db, propertyId: string): Promise<AuthContext> {
  const email = `booking-engine+${propertyId}@onepms.invalid`;
  let [user] = await db.select().from(s.users).where(eq(s.users.email, email));
  if (!user) [user] = await db.insert(s.users).values({ email, displayName: "Booking engine", passwordHash: null, isActive: false }).onConflictDoNothing().returning();
  if (!user) [user] = await db.select().from(s.users).where(eq(s.users.email, email));
  return { sessionId: "booking-engine", user: user!, propertyId, roleName: "Booking engine", permissions: new Set(["reservation.create", "guest.edit"]), mfaSetupRequired: false, origin: { source: "booking engine" } };
}
