import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, stationOf, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import {
  cardLabel, depositFor, expectedCash, folioBalance, getOrCreateFolio, openAuthorizations, openShiftFor, payCode, post,
  refundableCents, returnDepositNow, runPayment, type Actor,
} from "../domain/folio.js";
import { withTax } from "../domain/stay.js";
import { adminSetting } from "../domain/adminSettings.js";
import { nightsBetween } from "../domain/dates.js";

const Money = z.number().int().min(1).max(10_000_000);
const Key = z.string().min(8).max(100);
const Reference = z.string().trim().max(60).optional();
const Card = { cardBrand: z.enum(["VISA", "MC", "AMEX", "DISC"]), cardLast4: z.string().regex(/^\d{4}$/, "last 4 digits only") };
const Id = z.object({ id: z.uuid() });
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

export const folioRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const processor = ctx.processor;

  const bdOf = async (auth: AuthContext) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, auth.propertyId));
    return businessDate(ctx, auth.propertyId, p!.tz);
  };
  const actor = (auth: AuthContext, req?: FastifyRequest): Actor => ({ propertyId: auth.propertyId, userId: auth.user.id, stationId: stationOf(req) });
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, subjectId: string, after: object) =>
    ({ propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "folio", subjectId, after, ipAddress: req.ip });

  async function folioOfReservation(auth: AuthContext, reservationId: string) {
    const [res] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, reservationId), eq(s.reservations.propertyId, auth.propertyId)));
    if (!res) throw new HttpError(404, "Reservation not found");
    return { res, folio: await db.transaction((tx) => getOrCreateFolio(tx, auth.propertyId, reservationId)) };
  }

  async function loadFolio(auth: AuthContext, folioId: string) {
    const [folio] = await db.select().from(s.folios).where(and(eq(s.folios.id, folioId), eq(s.folios.propertyId, auth.propertyId)));
    if (!folio) throw new HttpError(404, "Folio not found");
    return folio;
  }
  const requireOpen = (f: typeof s.folios.$inferSelect) => { if (f.status !== "open") throw new HttpError(409, "This folio is closed"); };

  async function cashShiftOrFail(auth: AuthContext) {
    const shift = await openShiftFor(db, auth.propertyId, auth.user.id);
    if (!shift) throw new HttpError(409, "Open your cash drawer first (Folios & Payments → Cash drawer).");
    return shift;
  }

  // ---------------------------------------------------------------- Read
  app.get("/reservations/:id/folio", { preHandler: can("folio.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { res, folio } = await folioOfReservation(auth, id);
    const entries = await db.select({ ...entryCols, by: s.users.displayName }).from(s.folioEntries)
      .leftJoin(s.users, eq(s.users.id, s.folioEntries.postedBy))
      .where(eq(s.folioEntries.folioId, folio.id)).orderBy(asc(s.folioEntries.createdAt));
    const reversed = new Set(entries.filter((e) => e.reversesEntryId && e.kind === "reversal").map((e) => e.reversesEntryId));
    // What's left of each charge after partial adjustments (the most a new adjustment can take off).
    const takenOff = new Map<string, number>();
    for (const e of entries) if (e.reversesEntryId) takenOff.set(e.reversesEntryId, (takenOff.get(e.reversesEntryId) ?? 0) + e.amountCents);
    const payments = await db.select().from(s.paymentTransactions)
      .where(or(eq(s.paymentTransactions.folioId, folio.id), sql`${s.paymentTransactions.id} in (select payment_transaction_id from deposit_transactions dt join security_deposits sd on sd.id = dt.security_deposit_id where sd.reservation_id = ${id})`))
      .orderBy(desc(s.paymentTransactions.createdAt));
    const refundable = Object.fromEntries(await Promise.all(payments.filter((p) => p.status === "approved" && (p.type === "sale" || p.type === "capture" || p.type === "cash" || p.type === "check"))
      .map(async (p) => [p.id, await refundableCents(db, p.id)] as const)));
    const auths = await openAuthorizations(db, folio.id);
    const dep = await depositFor(db, id);
    // Department per line, as on the classic PMS folio: "Rooms-<room type> <rate plan>", the card brand or tender for payments, else the transaction code's name.
    const codeNames = new Map((await db.select({ code: s.transactionCodes.code, name: s.transactionCodes.name }).from(s.transactionCodes)
      .where(eq(s.transactionCodes.propertyId, auth.propertyId))).map((c) => [c.code, c.name]));
    const [stay] = await db.select({ roomType: s.roomTypes.name, ratePlan: s.ratePlans.name }).from(s.reservationRooms)
      .innerJoin(s.roomTypes, eq(s.roomTypes.id, s.reservationRooms.roomTypeId)).innerJoin(s.ratePlans, eq(s.ratePlans.id, s.reservationRooms.ratePlanId))
      .where(eq(s.reservationRooms.reservationId, id)).orderBy(sql`${s.reservationRooms.state} = 'active' desc`).limit(1);
    const payById = new Map(payments.map((p) => [p.id, p]));
    const BRAND: Record<string, string> = { VISA: "Visa", MC: "Mastercard", AMEX: "American Express", DISC: "Discover" };
    const department = (e: (typeof entries)[number]) => {
      const pay = e.paymentTransactionId ? payById.get(e.paymentTransactionId) : undefined;
      if (pay) return pay.method === "card" ? BRAND[pay.cardBrand ?? ""] ?? pay.cardBrand ?? "Card" : pay.method === "cash" ? "Cash" : pay.method === "check" ? "Check" : pay.method;
      if (e.transactionCode === "RM" && stay) return `Rooms-${stay.roomType}${stay.ratePlan ? ` ${stay.ratePlan}` : ""}`;
      return codeNames.get(e.transactionCode) ?? e.transactionCode;
    };
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const codes = await db.select({ code: s.transactionCodes.code, name: s.transactionCodes.name, defaultAmountCents: s.transactionCodes.defaultAmountCents })
      .from(s.transactionCodes).where(and(eq(s.transactionCodes.propertyId, auth.propertyId), eq(s.transactionCodes.userPostable, true), eq(s.transactionCodes.isActive, true)));
    const bd = await bdOf(auth);
    return {
      folio, reservationStatus: res.status, businessDate: bd,
      balanceCents: entries.reduce((a, e) => a + e.amountCents, 0),
      chargesCents: entries.filter((e) => e.amountCents > 0).reduce((a, e) => a + e.amountCents, 0),
      creditsCents: -entries.filter((e) => e.amountCents < 0).reduce((a, e) => a + e.amountCents, 0),
      entries: entries.map((e) => ({ ...e, department: department(e), isReversed: reversed.has(e.id), remainingCents: e.amountCents + (takenOff.get(e.id) ?? 0) })),
      upcomingNights: await upcomingNights(db, auth.propertyId, res, folio.id, bd),
      payments: payments.map((p) => ({ ...p, processorResponse: undefined, refundableCents: refundable[p.id] ?? 0 })),
      authorizations: auths.map((a) => ({ id: a.auth.id, cardBrand: a.auth.cardBrand, cardLast4: a.auth.cardLast4, amountCents: a.authorizedCents, remainingCents: a.remainingCents })),
      authorizedCents: auths.reduce((a, x) => a + x.remainingCents, 0),
      cardsOnFile: folio.guestId ? (await db.select({ id: s.paymentMethods.id, brand: s.paymentMethods.brand, last4: s.paymentMethods.last4, expMonth: s.paymentMethods.expMonth, expYear: s.paymentMethods.expYear })
        .from(s.paymentMethods).where(and(eq(s.paymentMethods.propertyId, auth.propertyId), eq(s.paymentMethods.guestId, folio.guestId), eq(s.paymentMethods.isActive, true)))
        .orderBy(desc(s.paymentMethods.createdAt))) : [],
      deposit: {
        requiredCents: prop!.securityDepositCents, policy: prop!.depositReturnPolicy,
        heldCents: dep?.heldCents ?? 0, status: dep?.deposit.status ?? "not_collected",
        method: dep?.holdPayment?.method ?? null, authorizeOnly: dep?.holdPayment?.type === "authorization", card: dep?.holdPayment ? cardLabel(dep.holdPayment.cardBrand, dep.holdPayment.cardLast4) : null,
        transactions: dep?.transactions ?? [],
      },
      chargeCodes: codes,
      myShiftOpen: !!(await openShiftFor(db, auth.propertyId, auth.user.id)),
      processorMode: await processor.modeFor(auth.propertyId),
    };
  });

  /**
   * Payment calculator, by dates, never past the departure date:
   *  - New stay: from the check-in date to the departure date.
   *  - Extension: from where the guest is paid through (the reservation's
   *    "next payment due", normally the old departure) to the new next
   *    payment due, which can't be after departure.
   * Every night not charged yet up to `to` is listed at the reservation's own
   * rate + tax (tax-free after the long-stay night). Nights before `from` are
   * flagged so the screen can show them as "owed before" (or covered by the
   * credit already on the folio).
   */
  app.get("/reservations/:id/pay-calc", { preHandler: can("folio.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional(), nights: z.coerce.number().int().min(1).max(400).optional() }).parse(req.query);
    const { res, folio } = await folioOfReservation(auth, id);
    const bd = await bdOf(auth);
    const balanceCents = await folioBalance(db, folio.id);
    const known = await db.select({ date: s.reservationNightlyRates.stayDate, cents: s.reservationNightlyRates.amountCents }).from(s.reservationNightlyRates)
      .innerJoin(s.reservationRooms, eq(s.reservationRooms.id, s.reservationNightlyRates.reservationRoomId))
      .where(and(eq(s.reservationRooms.reservationId, id), sql`${s.reservationRooms.state} <> 'cancelled'`))
      .orderBy(asc(s.reservationNightlyRates.stayDate));
    const rateOn = new Map(known.map((k) => [k.date, k.cents]));
    const posted = new Set((await db.select({ k: s.folioEntries.postingKey }).from(s.folioEntries)
      .where(and(eq(s.folioEntries.folioId, folio.id), eq(s.folioEntries.kind, "room")))).map((x) => x.k));
    const lastRate = res.rateOverrideCents ?? known.filter((k) => k.date < res.departureDate).at(-1)?.cents ?? known.at(-1)?.cents ?? 0;

    // Paid through a date inside the stay (set when a payment was taken): an extension starts there.
    const due = res.nextPaymentDue;
    const extending = !!due && due > res.arrivalDate && due < res.departureDate;
    const from = q.from ?? (extending ? due! : res.arrivalDate);
    const to = q.to ?? res.departureDate;
    if (to > res.departureDate) throw new HttpError(400, `Next payment due can't be after the departure date (${res.departureDate}). Extend the stay first.`);
    if (to <= from) throw new HttpError(400, "The pay-through date must be after the start date.");

    const nights: { date: string; rateCents: number; taxCents: number; exempt: boolean; exemptReason: string | null; beforeFrom: boolean }[] = [];
    for (let date = res.arrivalDate > bd ? res.arrivalDate : bd; date < to && (!q.nights || nights.filter((n) => !n.beforeFrom).length < q.nights); date = addDay(date)) {
      if (posted.has(`room:${id}:${date}`)) continue;
      const rateCents = rateOn.get(date) ?? lastRate;
      const [t] = await withTax(db, auth.propertyId, [{ date, rateCents }], nightsBetween(res.arrivalDate, date).length, res);
      nights.push({ date, rateCents, taxCents: t!.taxCents, exempt: t!.taxes.length === 0 && t!.exempt.length > 0, exemptReason: t!.exemptReason, beforeFrom: date < from });
    }
    return {
      balanceCents, arrivalDate: res.arrivalDate, departureDate: res.departureDate, nextPaymentDue: res.nextPaymentDue, extending, from, to,
      taxExempt: res.taxExempt, taxExemptReason: res.taxExemptReason, nights,
    };
  });

  // ---------------------------------------------------------------- Charges & corrections
  app.post("/folios/:id/charges", { preHandler: can("folio.post") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ code: z.string(), amountCents: Money, description: z.string().trim().max(200).optional(), idempotencyKey: Key }).parse(req.body);
    const folio = await loadFolio(auth, id);
    requireOpen(folio);
    const [code] = await db.select().from(s.transactionCodes).where(and(eq(s.transactionCodes.propertyId, auth.propertyId), eq(s.transactionCodes.code, b.code), eq(s.transactionCodes.userPostable, true), eq(s.transactionCodes.isActive, true)));
    if (!code) throw new HttpError(400, "Unknown charge code");
    const bd = await bdOf(auth);
    return db.transaction(async (tx) => {
      const entry = await post(tx, {
        propertyId: auth.propertyId, folioId: id, kind: "incidental", transactionCode: code.code, description: b.description || code.name,
        amountCents: b.amountCents, businessDate: bd, postingKey: `charge:${b.idempotencyKey}`, postedBy: auth.user.id,
      });
      if (entry) await writeAudit(tx, audit(auth, req, "folio.charge_posted", id, { code: code.code, amountCents: b.amountCents }));
      return { ok: true, duplicate: !entry };
    });
  });

  /** Reverse a charge (never edit it). Payments are refunded or voided instead. */
  app.post("/folio-entries/:id/reverse", { preHandler: can("folio.adjust") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(3, "give a reason").max(300) }).parse(req.body);
    const bd = await bdOf(auth);
    return db.transaction(async (tx) => {
      const [e] = await tx.select().from(s.folioEntries).where(and(eq(s.folioEntries.id, id), eq(s.folioEntries.propertyId, auth.propertyId)));
      if (!e) throw new HttpError(404, "Entry not found");
      if (e.kind === "payment" || e.kind === "refund") throw new HttpError(400, "Payments are corrected with Refund or Void, not reversal");
      if (e.kind === "transfer_in" || e.kind === "transfer_out") throw new HttpError(400, "Transfer it back instead");
      if (e.kind === "reversal" || e.reversesEntryId) throw new HttpError(400, "A reversal or adjustment can't be reversed. Post a new charge instead.");
      const [folio] = await tx.select().from(s.folios).where(eq(s.folios.id, e.folioId));
      requireOpen(folio!);
      // Only what partial adjustments left.
      const left = e.amountCents + await takenOffOf(tx, e.id);
      if (left === 0) throw new HttpError(409, "Nothing left to reverse on this charge");
      const rev = await post(tx, {
        propertyId: auth.propertyId, folioId: e.folioId, kind: "reversal", transactionCode: e.transactionCode,
        description: `Reversal: ${e.description} (${reason})`, amountCents: -left, businessDate: bd, stayDate: e.stayDate,
        reversesEntryId: e.id, taxRuleId: e.taxRuleId, postingKey: `reverse:${e.id}`, postedBy: auth.user.id,
      });
      if (!rev) throw new HttpError(409, "Already reversed");
      if (e.kind === "tax" && e.taxRuleId) {
        await tx.insert(s.taxTransactions).values({ propertyId: auth.propertyId, folioEntryId: rev.id, taxRuleId: e.taxRuleId, taxableAmountCents: 0, taxAmountCents: -left, businessDate: bd });
      }
      await writeAudit(tx, audit(auth, req, "folio.entry_reversed", e.folioId, { entryId: e.id, amountCents: left, reason }));
      return { ok: true };
    });
  });

  /**
   * Takes part of a charge off (a discount or correction). A room night's
   * taxes come off in the same proportion, so tax always matches the room.
   */
  app.post("/folio-entries/:id/adjust", { preHandler: can("folio.adjust") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      amountCents: Money, reason: z.string().trim().min(3, "give a reason").max(300), idempotencyKey: Key,
      /** Also send the money back to the card this folio was paid with (a card refund on that payment). */
      refundToPaymentId: z.uuid().optional(),
    }).parse(req.body);
    const bd = await bdOf(auth);
    // Check the card refund can happen before taking anything off.
    let refundTo: typeof s.paymentTransactions.$inferSelect | null = null;
    if (b.refundToPaymentId) {
      if (!auth.permissions.has("folio.refund")) throw new HttpError(403, "You can't refund payments");
      const [entry] = await db.select({ folioId: s.folioEntries.folioId }).from(s.folioEntries).where(and(eq(s.folioEntries.id, id), eq(s.folioEntries.propertyId, auth.propertyId)));
      const [p] = await db.select().from(s.paymentTransactions).where(and(eq(s.paymentTransactions.id, b.refundToPaymentId), eq(s.paymentTransactions.propertyId, auth.propertyId)));
      if (!entry || !p || p.folioId !== entry.folioId || p.method !== "card" || p.status !== "approved" || p.purpose !== "folio" || !["sale", "capture"].includes(p.type)) {
        throw new HttpError(400, "That card payment isn't on this folio");
      }
      const left = await refundableCents(db, p.id);
      if (left < b.amountCents) throw new HttpError(400, `Only ${(left / 100).toFixed(2)} can still go back to ${cardLabel(p.cardBrand, p.cardLast4)}`);
      refundTo = p;
    }
    const adjusted = await db.transaction(async (tx) => {
      const [e] = await tx.select().from(s.folioEntries).where(and(eq(s.folioEntries.id, id), eq(s.folioEntries.propertyId, auth.propertyId)));
      if (!e) throw new HttpError(404, "Entry not found");
      if (await postedKey(tx, auth.propertyId, `adjust:${b.idempotencyKey}`)) return { ok: true, duplicate: true, taxCents: 0, folioId: e.folioId };
      if (!["room", "fee", "incidental"].includes(e.kind) || e.reversesEntryId || e.amountCents <= 0) throw new HttpError(400, "Only room nights and charges can be adjusted");
      const [folio] = await tx.select().from(s.folios).where(eq(s.folios.id, e.folioId));
      requireOpen(folio!);
      const left = e.amountCents + await takenOffOf(tx, e.id);
      if (b.amountCents > left) throw new HttpError(400, `Only $${(left / 100).toFixed(2)} is left on this charge`);

      const adj = await post(tx, {
        propertyId: auth.propertyId, folioId: e.folioId, kind: "adjustment", transactionCode: e.transactionCode,
        description: `Adjustment: ${e.description} (${b.reason})`, amountCents: -b.amountCents, businessDate: bd, stayDate: e.stayDate,
        reversesEntryId: e.id, postingKey: `adjust:${b.idempotencyKey}`, postedBy: auth.user.id,
      });
      if (!adj) return { ok: true, duplicate: true, taxCents: 0, folioId: e.folioId };

      let taxCents = 0;
      if (e.kind === "room" && e.stayDate && (await adminSetting(tx, auth.propertyId, "taxes")).autoAdjustTaxes) {
        const taxes = await tx.select().from(s.folioEntries).where(and(eq(s.folioEntries.folioId, e.folioId), eq(s.folioEntries.kind, "tax"),
          eq(s.folioEntries.stayDate, e.stayDate), sql`${s.folioEntries.reversesEntryId} is null`));
        for (const t of taxes) {
          const tLeft = t.amountCents + await takenOffOf(tx, t.id);
          const share = Math.min(tLeft, Math.round((t.amountCents * b.amountCents) / e.amountCents));
          if (share <= 0) continue;
          const te = await post(tx, {
            propertyId: auth.propertyId, folioId: e.folioId, kind: "adjustment", transactionCode: t.transactionCode,
            description: `Adjustment: ${t.description}`, amountCents: -share, businessDate: bd, stayDate: t.stayDate,
            reversesEntryId: t.id, taxRuleId: t.taxRuleId, postingKey: `adjust:${b.idempotencyKey}:${t.id}`, postedBy: auth.user.id,
          });
          if (te && t.taxRuleId) {
            await tx.insert(s.taxTransactions).values({ propertyId: auth.propertyId, folioEntryId: te.id, taxRuleId: t.taxRuleId, taxableAmountCents: -b.amountCents, taxAmountCents: -share, businessDate: bd });
          }
          taxCents += share;
        }
      }
      await writeAudit(tx, audit(auth, req, "folio.entry_adjusted", e.folioId, { entryId: e.id, amountCents: b.amountCents, taxCents, reason: b.reason, refundToPaymentId: refundTo?.id ?? null }));
      return { ok: true, duplicate: false, taxCents, folioId: e.folioId };
    });
    if (!refundTo || adjusted.duplicate) return adjusted;

    // The adjustment (and its tax) goes back to the card, as far as that payment allows.
    const total = Math.min(b.amountCents + adjusted.taxCents, await refundableCents(db, refundTo.id));
    const txn = await runPayment(db, processor, actor(auth, req), {
      folioId: adjusted.folioId, type: "refund", method: "card", purpose: "folio", amountCents: total, idempotencyKey: `${b.idempotencyKey}:refund`,
      businessDate: bd, cardBrand: refundTo.cardBrand, cardLast4: refundTo.cardLast4, parent: refundTo, reason: b.reason,
      folioEntry: { kind: "refund", code: payCode("card"), description: `Refund ${cardLabel(refundTo.cardBrand, refundTo.cardLast4)} (adjustment: ${b.reason})`, signedCents: total },
    }, (tx, t) => writeAudit(tx, audit(auth, req, "payment.refunded", adjusted.folioId, { paymentId: t.id, originalId: refundTo!.id, amountCents: total, reason: b.reason, fromAdjustment: id })));
    // The adjustment stays either way; if the card refund didn't go through, the money is a credit on the folio.
    return {
      ...adjusted, refund: { status: txn.status, amountCents: total, card: cardLabel(refundTo.cardBrand, refundTo.cardLast4), paymentId: txn.id },
      message: txn.status === "approved" ? `Adjusted and ${(total / 100).toFixed(2)} refunded to ${cardLabel(refundTo.cardBrand, refundTo.cardLast4)}`
        : `Adjusted, but the refund to ${cardLabel(refundTo.cardBrand, refundTo.cardLast4)} was ${txn.status}. The money is a credit on the folio.`,
    };
  });

  /** Moves money owed from this folio to another guest's folio (e.g. one guest pays for a friend's room). */
  app.post("/folios/:id/transfer", { preHandler: can("folio.adjust") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ toReservationId: z.uuid(), amountCents: Money, reason: z.string().trim().min(3, "give a reason").max(300), idempotencyKey: Key }).parse(req.body);
    const bd = await bdOf(auth);
    return db.transaction(async (tx) => {
      const [from] = await tx.select().from(s.folios).where(and(eq(s.folios.id, id), eq(s.folios.propertyId, auth.propertyId))).for("update");
      if (!from) throw new HttpError(404, "Folio not found");
      if (await postedKey(tx, auth.propertyId, `xfer:${b.idempotencyKey}:out`)) return { ok: true, duplicate: true };
      requireOpen(from);
      const [target] = await tx.select().from(s.reservations).where(and(eq(s.reservations.id, b.toReservationId), eq(s.reservations.propertyId, auth.propertyId)));
      if (!target) throw new HttpError(404, "Reservation to transfer to not found");
      if (target.id === from.reservationId) throw new HttpError(400, "Pick a different reservation");
      if (target.status !== "confirmed" && target.status !== "checked_in") throw new HttpError(409, `That reservation is ${target.status.replace("_", " ")}`);
      const to = await getOrCreateFolio(tx, auth.propertyId, target.id);
      requireOpen(to);
      const balance = await folioBalance(tx, from.id);
      if (b.amountCents > balance) throw new HttpError(400, balance > 0 ? `Only $${(balance / 100).toFixed(2)} is owed on this folio` : "Nothing is owed on this folio");

      const label = async (folio: typeof s.folios.$inferSelect) => {
        const [x] = await tx.select({ first: s.guests.firstName, last: s.guests.lastName, room: s.rooms.number }).from(s.reservations)
          .innerJoin(s.guests, eq(s.guests.id, s.reservations.primaryGuestId))
          .leftJoin(s.reservationRooms, and(eq(s.reservationRooms.reservationId, s.reservations.id), eq(s.reservationRooms.state, "active")))
          .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
          .where(eq(s.reservations.id, folio.reservationId!));
        return `${x?.first ?? ""} ${x?.last ?? ""}${x?.room ? `, room ${x.room}` : ""}, folio ${folio.folioNumber}`;
      };
      const out = await post(tx, {
        propertyId: auth.propertyId, folioId: from.id, kind: "transfer_out", transactionCode: "XFER",
        description: `Transfer to ${await label(to)} (${b.reason})`, amountCents: -b.amountCents, businessDate: bd,
        postingKey: `xfer:${b.idempotencyKey}:out`, postedBy: auth.user.id,
      });
      if (!out) return { ok: true, duplicate: true };
      await post(tx, {
        propertyId: auth.propertyId, folioId: to.id, kind: "transfer_in", transactionCode: "XFER",
        description: `Transfer from ${await label(from)} (${b.reason})`, amountCents: b.amountCents, businessDate: bd,
        postingKey: `xfer:${b.idempotencyKey}:in`, postedBy: auth.user.id,
      });
      await writeAudit(tx, audit(auth, req, "folio.transferred", from.id, { toFolioId: to.id, toReservationId: target.id, amountCents: b.amountCents, reason: b.reason }));
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- Payments
  app.post("/folios/:id/payments", { preHandler: can("payment.take") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.discriminatedUnion("method", [
      z.object({
        method: z.literal("card"), amountCents: Money, idempotencyKey: Key, cardBrand: Card.cardBrand, cardLast4: Card.cardLast4.optional(),
        useAuthorizationId: z.uuid().optional(), paysThrough: IsoDate.optional(), reference: Reference,
        /** terminal = card present on the station's Shift4 terminal; on_file = saved card (token). Omitted = older API: brand + last 4 given. */
        entry: z.enum(["terminal", "on_file"]).optional(),
        paymentMethodId: z.uuid().optional(),
        /** Test terminal only: which test card is "tapped" (0002 declines, 0119 no answer). */
        testCardLast4: Card.cardLast4.optional(),
      }),
      z.object({ method: z.literal("cash"), amountCents: Money, idempotencyKey: Key, paysThrough: IsoDate.optional(), reference: Reference }),
      z.object({ method: z.literal("check"), amountCents: Money, idempotencyKey: Key, checkNumber: z.string().trim().max(30).optional(), paysThrough: IsoDate.optional(), reference: Reference }),
    ]).parse(req.body);
    const folio = await loadFolio(auth, id);
    requireOpen(folio);
    // From the payment calculator: this payment covers the stay up to this date.
    let paysFor: { id: string; departureDate: string; nextPaymentDue: string | null } | null = null;
    if (b.paysThrough) {
      if (!folio.reservationId) throw new HttpError(400, "This folio isn't a guest stay");
      const [r] = await db.select({ id: s.reservations.id, departureDate: s.reservations.departureDate, nextPaymentDue: s.reservations.nextPaymentDue }).from(s.reservations)
        .where(and(eq(s.reservations.id, folio.reservationId), eq(s.reservations.propertyId, auth.propertyId)));
      if (!r) throw new HttpError(404, "Reservation not found");
      if (b.paysThrough > r.departureDate) throw new HttpError(400, `Next payment due can't be after the departure date (${r.departureDate}). Extend the stay first.`);
      paysFor = r;
    }
    const bd = await bdOf(auth);
    const shift = b.method === "cash" ? await cashShiftOrFail(auth) : null;

    let parent = null;
    let type: "sale" | "capture" | "cash" | "check" = b.method === "card" ? "sale" : b.method;
    let brand: string | null = b.method === "card" ? b.cardBrand : null, last4: string | null = b.method === "card" ? b.cardLast4 ?? null : null;
    let saved: { id: string; token: string } | null = null;
    if (b.method === "card" && b.entry === "on_file" && !b.useAuthorizationId) {
      if (!b.paymentMethodId) throw new HttpError(400, "Choose the card on file");
      const [pm] = await db.select().from(s.paymentMethods).where(and(eq(s.paymentMethods.id, b.paymentMethodId), eq(s.paymentMethods.propertyId, auth.propertyId), eq(s.paymentMethods.isActive, true)));
      if (!pm || (folio.guestId && pm.guestId !== folio.guestId)) throw new HttpError(404, "That card isn't on file for this guest");
      saved = { id: pm.id, token: pm.processorToken }; brand = pm.brand; last4 = pm.last4;
    } else if (b.method === "card" && b.entry === "terminal") {
      // The terminal reads the card. The test terminal "reads" the chosen test card.
      last4 = b.testCardLast4 ?? "4242";
    } else if (b.method === "card" && !b.useAuthorizationId && !last4) {
      throw new HttpError(400, "cardLast4: last 4 digits only");
    }
    if (b.method === "card" && b.useAuthorizationId) {
      const auths = await openAuthorizations(db, id);
      const a = auths.find((x) => x.auth.id === b.useAuthorizationId);
      if (!a) throw new HttpError(400, "That authorization isn't open");
      if (b.amountCents > a.remainingCents) throw new HttpError(400, `Only ${(a.remainingCents / 100).toFixed(2)} is left on that authorization`);
      parent = a.auth; type = "capture"; brand = a.auth.cardBrand as any; last4 = a.auth.cardLast4;
    }
    const how = b.method === "card" ? (saved ? " (card on file)" : b.entry === "terminal" ? " (terminal)" : "") : "";
    const label = (b.method === "card" ? `${type === "capture" ? "Card capture" : "Card payment"} ${cardLabel(brand, last4)}${how}` : b.method === "cash" ? "Cash payment" : `Check / money order${b.method === "check" && b.checkNumber ? ` #${b.checkNumber}` : ""}`)
      + (b.reference ? ` · ref ${b.reference}` : "");
    const txn = await runPayment(db, processor, actor(auth, req), {
      folioId: id, type, method: b.method, purpose: "folio", amountCents: b.amountCents, idempotencyKey: b.idempotencyKey, businessDate: bd,
      cardBrand: brand, cardLast4: last4, parent, cashShiftId: shift?.id ?? null, paymentMethod: saved, requireTerminal: b.method === "card" && b.entry === "terminal" && !parent,
      folioEntry: { kind: "payment", code: payCode(b.method), description: label, signedCents: -b.amountCents },
    }, (tx, t) => writeAudit(tx, audit(auth, req, "payment.taken", id, { paymentId: t.id, method: b.method, amountCents: b.amountCents, status: t.status })));
    if (paysFor && b.paysThrough && txn.status === "approved" && paysFor.nextPaymentDue !== b.paysThrough) {
      await db.transaction(async (tx) => {
        await tx.update(s.reservations).set({ nextPaymentDue: b.paysThrough!, updatedAt: new Date() }).where(eq(s.reservations.id, paysFor!.id));
        await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "reservation.next_payment_due_set", subjectType: "reservation", subjectId: paysFor!.id, before: { nextPaymentDue: paysFor!.nextPaymentDue }, after: { nextPaymentDue: b.paysThrough, paymentId: txn.id }, ipAddress: req.ip });
      });
    }
    return paymentReply(txn);
  });

  app.post("/folios/:id/authorize", { preHandler: can("payment.take") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ amountCents: Money, idempotencyKey: Key, ...Card }).parse(req.body);
    const folio = await loadFolio(auth, id);
    requireOpen(folio);
    const txn = await runPayment(db, processor, actor(auth, req), {
      folioId: id, type: "authorization", method: "card", purpose: "folio", amountCents: b.amountCents, idempotencyKey: b.idempotencyKey,
      businessDate: await bdOf(auth), cardBrand: b.cardBrand, cardLast4: b.cardLast4, folioEntry: null,
    }, (tx, t) => writeAudit(tx, audit(auth, req, "payment.authorized", id, { paymentId: t.id, amountCents: b.amountCents })));
    return paymentReply(txn);
  });

  /**
   * Incremental authorization: raise an open card authorization (e.g. the stay
   * is extended) on the same Shift4 invoice instead of a new, unrelated charge.
   * TODO(SHIFT4-DOCS): confirm the lodging incremental flow with the API Analyst.
   */
  app.post("/payments/:id/increment", { preHandler: can("payment.take") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ amountCents: Money, idempotencyKey: Key }).parse(req.body);
    const [orig] = await db.select().from(s.paymentTransactions).where(and(eq(s.paymentTransactions.id, id), eq(s.paymentTransactions.propertyId, auth.propertyId)));
    if (!orig || orig.type !== "authorization" || orig.status !== "approved" || orig.method !== "card" || !orig.folioId) throw new HttpError(400, "Only an approved card authorization on a folio can be increased");
    const folio = await loadFolio(auth, orig.folioId);
    requireOpen(folio);
    if (!(await openAuthorizations(db, folio.id)).some((a) => a.auth.id === id)) throw new HttpError(409, "That authorization is no longer open");
    const txn = await runPayment(db, processor, actor(auth, req), {
      folioId: folio.id, type: "incremental_authorization", method: "card", purpose: "folio", amountCents: b.amountCents, idempotencyKey: b.idempotencyKey,
      businessDate: await bdOf(auth), cardBrand: orig.cardBrand, cardLast4: orig.cardLast4, parent: orig, folioEntry: null,
    }, (tx, t) => writeAudit(tx, audit(auth, req, "payment.authorization_increased", folio.id, { paymentId: t.id, authorizationId: id, amountCents: b.amountCents })));
    return paymentReply(txn);
  });

  /** Refund part or all of a payment, back the way it came (card → card, cash → cash). */
  app.post("/payments/:id/refund", { preHandler: can("folio.refund") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ amountCents: Money, reason: z.string().trim().min(3, "give a reason").max(300), idempotencyKey: Key }).parse(req.body);
    const [orig] = await db.select().from(s.paymentTransactions).where(and(eq(s.paymentTransactions.id, id), eq(s.paymentTransactions.propertyId, auth.propertyId)));
    if (!orig || orig.purpose !== "folio" || orig.status !== "approved" || !["sale", "capture", "cash", "check"].includes(orig.type)) throw new HttpError(400, "That payment can't be refunded");
    const left = await refundableCents(db, id);
    if (b.amountCents > left) throw new HttpError(400, `Only ${(left / 100).toFixed(2)} can still be refunded on this payment`);
    const folio = await loadFolio(auth, orig.folioId!);
    requireOpen(folio);
    const shift = orig.method === "cash" ? await cashShiftOrFail(auth) : null;
    const txn = await runPayment(db, processor, actor(auth, req), {
      folioId: folio.id, type: "refund", method: orig.method as any, purpose: "folio", amountCents: b.amountCents, idempotencyKey: b.idempotencyKey,
      businessDate: await bdOf(auth), cardBrand: orig.cardBrand, cardLast4: orig.cardLast4, parent: orig, cashShiftId: shift?.id ?? null, reason: b.reason,
      folioEntry: { kind: "refund", code: payCode(orig.method), description: `Refund ${orig.method === "card" ? cardLabel(orig.cardBrand, orig.cardLast4) : orig.method} (${b.reason})`, signedCents: b.amountCents },
    }, (tx, t) => writeAudit(tx, audit(auth, req, "payment.refunded", folio.id, { paymentId: t.id, originalId: id, amountCents: b.amountCents, reason: b.reason })));
    return paymentReply(txn);
  });

  /** Void a card payment taken today (cancels it at the processor before settlement). */
  app.post("/payments/:id/void", { preHandler: can("payment.void") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ reason: z.string().trim().min(3, "give a reason").max(300), idempotencyKey: Key }).parse(req.body);
    const bd = await bdOf(auth);
    const [orig] = await db.select().from(s.paymentTransactions).where(and(eq(s.paymentTransactions.id, id), eq(s.paymentTransactions.propertyId, auth.propertyId)));
    if (!orig || orig.method !== "card" || orig.status !== "approved" || !["sale", "capture", "authorization"].includes(orig.type)) throw new HttpError(400, "Only approved card payments or authorizations can be voided");
    if (orig.purpose === "deposit") throw new HttpError(400, "Use Return deposit for deposits");
    if (orig.businessDate !== bd) throw new HttpError(409, "Only today's card payments can be voided. Use Refund instead.");
    const left = orig.type === "authorization" ? (await openAuthorizations(db, orig.folioId!)).find((a) => a.auth.id === id)?.remainingCents ?? 0 : await refundableCents(db, id);
    if (left !== orig.amountCents) throw new HttpError(409, "Part of this payment was already refunded or captured. Use Refund instead.");
    const onFolio = orig.type !== "authorization" && orig.purpose === "folio";
    if (onFolio) requireOpen(await loadFolio(auth, orig.folioId!));
    const txn = await runPayment(db, processor, actor(auth, req), {
      folioId: orig.folioId, type: "void", method: "card", purpose: orig.purpose as any, amountCents: orig.amountCents, idempotencyKey: b.idempotencyKey,
      businessDate: bd, cardBrand: orig.cardBrand, cardLast4: orig.cardLast4, parent: orig, reason: b.reason,
      folioEntry: onFolio ? { kind: "reversal", code: "PMT-CARD", description: `Void ${cardLabel(orig.cardBrand, orig.cardLast4)} (${b.reason})`, signedCents: orig.amountCents } : null,
    }, (tx, t) => writeAudit(tx, audit(auth, req, "payment.voided", orig.folioId ?? "", { paymentId: t.id, originalId: id, reason: b.reason })));
    return paymentReply(txn);
  });

  // ---------------------------------------------------------------- Security deposit
  app.post("/reservations/:id/deposit", { preHandler: can("payment.take") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.discriminatedUnion("method", [
      z.object({ method: z.literal("card"), idempotencyKey: Key, amountCents: Money.optional(), ...Card }),
      /** Hold only: nothing is charged unless the guest owes money at checkout. */
      z.object({ method: z.literal("card_auth"), idempotencyKey: Key, amountCents: Money.optional(), ...Card }),
      z.object({ method: z.literal("cash"), idempotencyKey: Key, amountCents: Money.optional() }),
    ]).parse(req.body);
    const { res } = await folioOfReservation(auth, id);
    if (res.status !== "confirmed" && res.status !== "checked_in") throw new HttpError(409, "Deposits are taken for upcoming or in-house guests");
    const existing = await depositFor(db, id);
    if (existing && existing.heldCents > 0) throw new HttpError(409, "A deposit is already held");
    const [prop] = await db.select().from(s.properties).where(eq(s.properties.id, auth.propertyId));
    const amount = b.amountCents ?? prop!.securityDepositCents;
    const shift = b.method === "cash" ? await cashShiftOrFail(auth) : null;
    const bd = await bdOf(auth);
    const dep = existing?.deposit ?? (await db.insert(s.securityDeposits).values({ propertyId: auth.propertyId, reservationId: id, requiredCents: amount }).returning())[0]!;
    const isCard = b.method === "card" || b.method === "card_auth";
    const txn = await runPayment(db, processor, actor(auth, req), {
      folioId: null, type: b.method === "card" ? "sale" : b.method === "card_auth" ? "authorization" : "cash",
      method: isCard ? "card" : "cash", purpose: "deposit", amountCents: amount, idempotencyKey: b.idempotencyKey,
      businessDate: bd, cardBrand: isCard ? b.cardBrand : null, cardLast4: isCard ? b.cardLast4 : null, cashShiftId: shift?.id ?? null, folioEntry: null,
    }, async (tx, t) => {
      await tx.insert(s.depositTransactions).values({ securityDepositId: dep.id, kind: "hold", amountCents: amount, businessDate: bd, paymentTransactionId: t.id, idempotencyKey: `dep:${b.idempotencyKey}`, createdBy: auth.user.id });
      await tx.update(s.securityDeposits).set({ status: "held" }).where(eq(s.securityDeposits.id, dep.id));
      await writeAudit(tx, audit(auth, req, "deposit.collected", id, { amountCents: amount, method: b.method }));
    });
    return paymentReply(txn);
  });

  app.post("/reservations/:id/deposit/return", { preHandler: can("folio.refund") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { idempotencyKey } = z.object({ idempotencyKey: Key }).parse(req.body);
    const { res } = await folioOfReservation(auth, id);
    if (res.status === "checked_in") throw new HttpError(409, "The guest is still in house. The deposit is handled at check-out.");
    const txn = await returnDeposit(auth, id, idempotencyKey, req);
    if (!txn) throw new HttpError(409, "No deposit is held");
    return paymentReply(txn);
  });

  const returnDeposit = async (auth: AuthContext, reservationId: string, key: string, req: FastifyRequest) =>
    returnDepositNow(db, processor, actor(auth, req), reservationId, key, await bdOf(auth), () => cashShiftOrFail(auth),
      (tx, amountCents, method) => writeAudit(tx, audit(auth, req, "deposit.returned", reservationId, { amountCents, method })));

  // ---------------------------------------------------------------- Cash drawer
  app.get("/cash-shift", { preHandler: can("cash.shift") }, async (req) => {
    const auth = requireAuth(req);
    const shift = await openShiftFor(db, auth.propertyId, auth.user.id);
    const recent = await db.select({ shift: s.cashShifts, user: s.users.displayName }).from(s.cashShifts).innerJoin(s.users, eq(s.users.id, s.cashShifts.userId))
      .where(eq(s.cashShifts.propertyId, auth.propertyId)).orderBy(desc(s.cashShifts.openedAt)).limit(20);
    const payments = shift ? await db.select().from(s.paymentTransactions).where(eq(s.paymentTransactions.cashShiftId, shift.id)).orderBy(desc(s.paymentTransactions.createdAt)) : [];
    return { shift, totals: shift ? await expectedCash(db, shift) : null, payments, recent: recent.map((r) => ({ ...r.shift, userName: r.user })) };
  });

  /**
   * Must this person open a drawer before working? Staff who take cash, with
   * no drawer open, when the hotel's rule says so: "always", or "after_audit"
   * (their last drawer belongs to an earlier business day, i.e. night audit ran).
   */
  app.get("/cash-shift/required", async (req) => {
    const auth = requireAuth(req);
    const no = { required: false as const };
    if (!auth.permissions.has("cash.shift")) return no;
    const rule = (await adminSetting(db, auth.propertyId, "shiftClose")).requireOpenDrawer;
    if (rule === "off" || (await openShiftFor(db, auth.propertyId, auth.user.id))) return no;
    const [last] = await db.select().from(s.cashShifts).where(and(eq(s.cashShifts.propertyId, auth.propertyId), eq(s.cashShifts.userId, auth.user.id))).orderBy(desc(s.cashShifts.openedAt)).limit(1);
    const bd = await bdOf(auth);
    const required = rule === "always" || (!!last && last.businessDate < bd);
    if (!required) return no;
    return { required: true, businessDate: bd, drawerName: last?.drawerName ?? "Front Desk 1", openingFloatCents: last?.openingFloatCents ?? 0 };
  });

  app.post("/cash-shift/open", { preHandler: can("cash.shift") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ drawerName: z.string().trim().min(1).max(40), openingFloatCents: z.number().int().min(0).max(1_000_000) }).parse(req.body);
    if (await openShiftFor(db, auth.propertyId, auth.user.id)) throw new HttpError(409, "Your drawer is already open");
    const bd = await bdOf(auth);
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(s.cashShifts).values({ propertyId: auth.propertyId, userId: auth.user.id, drawerName: b.drawerName, openingFloatCents: b.openingFloatCents, businessDate: bd }).returning();
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "cash.shift_opened", subjectType: "cash_shift", subjectId: row!.id, after: b, ipAddress: req.ip });
      return row;
    });
  });

  /** Count and close a drawer. A difference beyond the tolerance needs a manager; a note when the rules ask for one. */
  async function closeShift(tx: Db, auth: AuthContext, shift: typeof s.cashShifts.$inferSelect, b: { countedCashCents: number; note?: string | undefined }, ip: string, byManager: boolean) {
    const { expectedCents } = await expectedCash(tx, shift);
    const variance = b.countedCashCents - expectedCents;
    const rules = await adminSetting(tx, auth.propertyId, "shiftClose");
    if (variance !== 0) {
      if (Math.abs(variance) > rules.toleranceCents && !auth.permissions.has("cash.variance")) throw new HttpError(403, `The drawer is ${variance > 0 ? "over" : "short"} by $${(Math.abs(variance) / 100).toFixed(2)}. Recount, or ask a manager to close it.`);
      if (!b.note && (rules.requireNoteForAnyDifference || Math.abs(variance) > rules.toleranceCents)) throw new HttpError(400, "Explain the difference in the note");
    }
    const [row] = await tx.update(s.cashShifts).set({
      closedAt: new Date(), closedBy: auth.user.id, expectedCashCents: expectedCents, countedCashCents: b.countedCashCents, varianceCents: variance, varianceNote: b.note ?? null,
    }).where(and(eq(s.cashShifts.id, shift.id), isNull(s.cashShifts.closedAt))).returning();
    if (!row) throw new HttpError(409, "That drawer was already closed");
    await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "cash.shift_closed", subjectType: "cash_shift", subjectId: shift.id, after: { expectedCents, countedCashCents: b.countedCashCents, varianceCents: variance, note: b.note ?? null, closedForUserId: byManager ? shift.userId : null }, ipAddress: ip });
    return row;
  }
  const CloseBody = z.object({ countedCashCents: z.number().int().min(0).max(10_000_000), note: z.string().trim().max(300).optional() });

  app.post("/cash-shift/close", { preHandler: can("cash.shift") }, async (req) => {
    const auth = requireAuth(req);
    const b = CloseBody.parse(req.body);
    return db.transaction(async (tx) => {
      const shift = await openShiftFor(tx, auth.propertyId, auth.user.id);
      if (!shift) throw new HttpError(409, "Your drawer isn't open");
      return closeShift(tx, auth, shift, b, req.ip, false);
    });
  });

  /**
   * Someone else's open drawer (e.g. left open at shift change, blocking
   * Night Audit): the night auditor or a manager counts and closes it.
   */
  const mayCloseOthers = (auth: AuthContext) => auth.permissions.has("night_audit.run") || auth.permissions.has("cash.variance");
  app.get("/cash-shifts/:id", async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [r] = await db.select({ shift: s.cashShifts, user: s.users.displayName }).from(s.cashShifts).innerJoin(s.users, eq(s.users.id, s.cashShifts.userId))
      .where(and(eq(s.cashShifts.id, id), eq(s.cashShifts.propertyId, auth.propertyId)));
    if (!r) throw new HttpError(404, "Drawer not found");
    if (r.shift.userId !== auth.user.id && !mayCloseOthers(auth)) throw new HttpError(403, "You can only see your own drawer");
    return { ...r.shift, userName: r.user, ...(await expectedCash(db, r.shift)) };
  });
  app.post("/cash-shifts/:id/close", async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = CloseBody.parse(req.body);
    return db.transaction(async (tx) => {
      const [shift] = await tx.select().from(s.cashShifts).where(and(eq(s.cashShifts.id, id), eq(s.cashShifts.propertyId, auth.propertyId))).for("update");
      if (!shift || shift.closedAt) throw new HttpError(409, "That drawer isn't open");
      const mine = shift.userId === auth.user.id;
      if (!mine && !mayCloseOthers(auth)) throw new HttpError(403, "Only the night auditor or a manager can close someone else's drawer");
      if (mine && !auth.permissions.has("cash.shift")) throw new HttpError(403, "You can't close drawers");
      return closeShift(tx, auth, shift, b, req.ip, !mine);
    });
  });

  /** Today's payments at the property (Folios & Payments page). */
  app.get("/payments", { preHandler: can("folio.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query);
    const date = q.date ?? (await bdOf(auth));
    const rows = await db.select({
      p: s.paymentTransactions, by: s.users.displayName, reservationId: s.folios.reservationId,
      guest: sql<string>`(select g.first_name || ' ' || g.last_name from reservations r join guests g on g.id = r.primary_guest_id where r.id = ${s.folios.reservationId})`,
    }).from(s.paymentTransactions)
      .leftJoin(s.users, eq(s.users.id, s.paymentTransactions.createdBy))
      .leftJoin(s.folios, eq(s.folios.id, s.paymentTransactions.folioId))
      .where(and(eq(s.paymentTransactions.propertyId, auth.propertyId), eq(s.paymentTransactions.businessDate, date)))
      .orderBy(desc(s.paymentTransactions.createdAt));
    return { date, rows: rows.map((r) => ({ ...r.p, processorResponse: undefined, by: r.by, reservationId: r.reservationId, guest: r.guest })) };
  });
};

const addDay = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);

/** A resent request (same key) is answered as done instead of re-checked. */
async function postedKey(tx: Db, propertyId: string, postingKey: string) {
  const [r] = await tx.select({ id: s.folioEntries.id }).from(s.folioEntries).where(and(eq(s.folioEntries.propertyId, propertyId), eq(s.folioEntries.postingKey, postingKey)));
  return !!r;
}

/** Sum of adjustments/reversals already posted against an entry (negative for a charge). */
async function takenOffOf(tx: Db, entryId: string) {
  const [r] = await tx.select({ t: sql<number>`coalesce(sum(${s.folioEntries.amountCents}), 0)::bigint` }).from(s.folioEntries).where(eq(s.folioEntries.reversesEntryId, entryId));
  return Number(r?.t ?? 0);
}

/** Nights not charged yet (room + tax each), for the payment calculator. */
async function upcomingNights(db: Db, propertyId: string, res: typeof s.reservations.$inferSelect, folioId: string, bd: string) {
  if (res.status !== "confirmed" && res.status !== "checked_in") return [];
  const rows = await db.select({ date: s.reservationNightlyRates.stayDate, cents: s.reservationNightlyRates.amountCents }).from(s.reservationNightlyRates)
    .innerJoin(s.reservationRooms, eq(s.reservationRooms.id, s.reservationNightlyRates.reservationRoomId))
    .where(and(eq(s.reservationRooms.reservationId, res.id), sql`${s.reservationRooms.state} <> 'cancelled'`,
      sql`${s.reservationNightlyRates.stayDate} >= ${res.arrivalDate}`, sql`${s.reservationNightlyRates.stayDate} < ${res.departureDate}`))
    .orderBy(asc(s.reservationNightlyRates.stayDate));
  const posted = new Set((await db.select({ k: s.folioEntries.postingKey }).from(s.folioEntries)
    .where(and(eq(s.folioEntries.folioId, folioId), eq(s.folioEntries.kind, "room")))).map((x) => x.k));
  const out: { date: string; rateCents: number; taxCents: number }[] = [];
  for (const r of rows) {
    if (posted.has(`room:${res.id}:${r.date}`) || r.date < bd) continue;
    const [q] = await withTax(db, propertyId, [{ date: r.date, rateCents: r.cents }], nightsBetween(res.arrivalDate, r.date).length, res);
    out.push({ date: r.date, rateCents: r.cents, taxCents: q!.taxCents });
  }
  return out;
}

const entryCols = {
  id: s.folioEntries.id, kind: s.folioEntries.kind, transactionCode: s.folioEntries.transactionCode, description: s.folioEntries.description,
  amountCents: s.folioEntries.amountCents, businessDate: s.folioEntries.businessDate, stayDate: s.folioEntries.stayDate,
  reversesEntryId: s.folioEntries.reversesEntryId, paymentTransactionId: s.folioEntries.paymentTransactionId,
  postedBySystem: s.folioEntries.postedBySystem, createdAt: s.folioEntries.createdAt,
};

export function paymentReply(t: typeof s.paymentTransactions.$inferSelect) {
  if (t.status === "declined") throw new HttpError(402, `Card declined: ${t.responseMessage}`);
  if (t.status === "unknown" || t.status === "pending") throw new HttpError(504, "No answer from the card processor. The payment is marked \"unknown\". Don't retry with a new card until a manager checks it.");
  if (t.status === "error") throw new HttpError(502, `Processor error: ${t.responseMessage}`);
  return { ok: true, paymentId: t.id, status: t.status, authCode: t.authCode };
}
