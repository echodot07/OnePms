/**
 * Folio ledger rules:
 *  - Entries are never edited or deleted (database triggers enforce it).
 *  - Every posting has a unique posting key, so re-running never double-posts.
 *  - Positive = charge, negative = payment/credit. Balance = sum.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";
import { nightsBetween } from "./dates.js";
import { withTax } from "./stay.js";
import type { PaymentProcessor, ProcessorResult } from "../integrations/shift4.js";

export type Actor = { propertyId: string; userId: string };

// ---------------------------------------------------------------- Folio basics

export async function getOrCreateFolio(tx: Db, propertyId: string, reservationId: string) {
  const [existing] = await tx.select().from(s.folios).where(and(eq(s.folios.reservationId, reservationId), eq(s.folios.propertyId, propertyId))).orderBy(asc(s.folios.createdAt)).limit(1);
  if (existing) return existing;
  const [res] = await tx.select().from(s.reservations).where(eq(s.reservations.id, reservationId));
  if (!res) throw new HttpError(404, "Reservation not found");
  const [created] = await tx.insert(s.folios).values({
    propertyId, reservationId, guestId: res.primaryGuestId, folioNumber: `F${res.confirmationNumber.slice(1)}`, label: "Guest",
  }).onConflictDoNothing().returning();
  if (created) return created;
  const [again] = await tx.select().from(s.folios).where(eq(s.folios.reservationId, reservationId));
  return again!;
}

export async function folioBalance(tx: Db, folioId: string) {
  const [r] = await tx.select({ b: sql<number>`coalesce(sum(${s.folioEntries.amountCents}), 0)::bigint` }).from(s.folioEntries).where(eq(s.folioEntries.folioId, folioId));
  return Number(r?.b ?? 0);
}

async function codeId(tx: Db, propertyId: string, code: string) {
  const [c] = await tx.select().from(s.transactionCodes).where(and(eq(s.transactionCodes.propertyId, propertyId), eq(s.transactionCodes.code, code)));
  return c ?? null;
}

/** Tax rules added after setup get their TAX-<code> transaction code on first use. */
async function ensureTaxCode(tx: Db, propertyId: string, taxCode: string, name: string) {
  const code = `TAX-${taxCode}`;
  if (await codeId(tx, propertyId, code)) return code;
  const accts = await tx.select().from(s.glAccounts).where(and(eq(s.glAccounts.propertyId, propertyId), inArray(s.glAccounts.code, ["1200", "2100"])));
  await tx.insert(s.transactionCodes).values({
    propertyId, code, name, category: "tax",
    debitAccountId: accts.find((a) => a.code === "1200")!.id, creditAccountId: accts.find((a) => a.code === "2100")!.id,
  }).onConflictDoNothing();
  return code;
}

type NewEntry = Omit<typeof s.folioEntries.$inferInsert, "id" | "createdAt">;

/** Idempotent: returns null if this posting key was already used. */
export async function post(tx: Db, e: NewEntry) {
  const [row] = await tx.insert(s.folioEntries).values(e).onConflictDoNothing({ target: [s.folioEntries.propertyId, s.folioEntries.postingKey] }).returning();
  return row ?? null;
}

// ---------------------------------------------------------------- Room & tax

/**
 * Posts room + tax for every night of the stay before `upTo` that isn't
 * posted yet. Night audit calls it with tomorrow; check-out with the
 * departure date (so a same-day stay still pays one night).
 */
export async function postNights(tx: Db, actor: Actor, reservationId: string, upTo: string, businessDate: string, system: string | null) {
  const [res] = await tx.select().from(s.reservations).where(eq(s.reservations.id, reservationId));
  if (!res) throw new HttpError(404, "Reservation not found");
  const folio = await getOrCreateFolio(tx, actor.propertyId, reservationId);
  if (folio.status !== "open") return { nights: 0, roomCents: 0, taxCents: 0 };

  const rows = await stayNights(tx, res, upTo);
  let nights = 0, roomCents = 0, taxCents = 0;
  for (const { rate, roomNumber } of rows) {
    const nightNumber = nightsBetween(res.arrivalDate, rate.stayDate).length + 1;
    const roomEntry = await post(tx, {
      propertyId: actor.propertyId, folioId: folio.id, kind: "room", transactionCode: "RM",
      description: `Room ${roomNumber ?? ""} · night ${nightNumber} (${rate.stayDate})`.replace("Room  ", "Room "),
      amountCents: rate.amountCents, businessDate, stayDate: rate.stayDate,
      postingKey: `room:${reservationId}:${rate.stayDate}`, postedBy: actor.userId, postedBySystem: system,
    });
    if (!roomEntry) continue; // already posted
    nights++; roomCents += rate.amountCents;

    const [q] = await withTax(tx, actor.propertyId, [{ date: rate.stayDate, rateCents: rate.amountCents }], nightNumber - 1, res);
    for (const t of q!.taxes) {
      if (!t.cents) continue; // complimentary night: nothing to post
      const code = await ensureTaxCode(tx, actor.propertyId, t.code, t.name);
      const entry = await post(tx, {
        propertyId: actor.propertyId, folioId: folio.id, kind: "tax", transactionCode: code, description: `${t.name} (${rate.stayDate})`,
        amountCents: t.cents, businessDate, stayDate: rate.stayDate, taxRuleId: t.ruleId,
        postingKey: `tax:${reservationId}:${rate.stayDate}:${t.code}`, postedBy: actor.userId, postedBySystem: system,
      });
      if (entry) {
        taxCents += t.cents;
        await tx.insert(s.taxTransactions).values({ propertyId: actor.propertyId, folioEntryId: entry.id, taxRuleId: t.ruleId, taxableAmountCents: rate.amountCents, taxAmountCents: t.cents, businessDate });
      }
    }
    // Record exempt nights too, for the tax report.
    for (const t of q!.exempt) {
      await tx.insert(s.taxTransactions).values({ propertyId: actor.propertyId, folioEntryId: roomEntry.id, taxRuleId: t.ruleId, taxableAmountCents: rate.amountCents, taxAmountCents: 0, isExempt: true, exemptReason: q!.exemptReason === "manual" ? `manual: ${res.taxExemptReason ?? ""}`.trim() : "long_stay", businessDate });
    }
  }
  return { nights, roomCents, taxCents };
}

/** Nights of the stay before `upTo`, with their price and room. */
function stayNights(tx: Db, res: typeof s.reservations.$inferSelect, upTo: string) {
  return tx.select({ rate: s.reservationNightlyRates, rr: s.reservationRooms, roomNumber: s.rooms.number })
    .from(s.reservationNightlyRates)
    .innerJoin(s.reservationRooms, eq(s.reservationRooms.id, s.reservationNightlyRates.reservationRoomId))
    .leftJoin(s.rooms, eq(s.rooms.id, s.reservationRooms.roomId))
    .where(and(eq(s.reservationRooms.reservationId, res.id), sql`${s.reservationRooms.state} <> 'cancelled'`,
      sql`${s.reservationNightlyRates.stayDate} < ${upTo}`, sql`${s.reservationNightlyRates.stayDate} >= ${res.arrivalDate}`,
      sql`${s.reservationNightlyRates.stayDate} < ${res.departureDate}`))
    .orderBy(asc(s.reservationNightlyRates.stayDate));
}

/** Last night check-out charges for: through departure, or today for an early check-out (at least one night). */
export function checkoutUpTo(departureDate: string, roomStartDate: string, businessDate: string) {
  const oneNight = addDays(roomStartDate, 1);
  const upTo = businessDate > oneNight ? businessDate : oneNight;
  return departureDate < upTo ? departureDate : upTo;
}
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);

/**
 * What check-out will ask for, without posting anything: the balance, plus
 * room and tax for nights not posted yet, minus what the deposit covers.
 */
export async function checkoutPreview(db: Db, propertyId: string, reservationId: string, businessDate: string) {
  const [res] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, reservationId), eq(s.reservations.propertyId, propertyId)));
  if (!res) throw new HttpError(404, "Reservation not found");
  const [rr] = await db.select().from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, reservationId), eq(s.reservationRooms.state, "active")));
  const [folio] = await db.select().from(s.folios).where(and(eq(s.folios.reservationId, reservationId), eq(s.folios.propertyId, propertyId))).orderBy(asc(s.folios.createdAt)).limit(1);
  const balanceCents = folio ? await folioBalance(db, folio.id) : 0;

  let unpostedCents = 0, unpostedNights = 0;
  if (rr && (!folio || folio.status === "open")) {
    const rows = await stayNights(db, res, checkoutUpTo(res.departureDate, rr.startDate, businessDate));
    const keys = rows.map((r) => `room:${reservationId}:${r.rate.stayDate}`);
    const posted = folio && keys.length
      ? new Set((await db.select({ k: s.folioEntries.postingKey }).from(s.folioEntries).where(and(eq(s.folioEntries.folioId, folio.id), inArray(s.folioEntries.postingKey, keys)))).map((x) => x.k))
      : new Set<string | null>();
    for (const { rate } of rows) {
      if (posted.has(`room:${reservationId}:${rate.stayDate}`)) continue;
      const nightNumber = nightsBetween(res.arrivalDate, rate.stayDate).length + 1;
      const [q] = await withTax(db, propertyId, [{ date: rate.stayDate, rateCents: rate.amountCents }], nightNumber - 1, res);
      unpostedCents += rate.amountCents + q!.taxCents;
      unpostedNights++;
    }
  }
  const dueCents = balanceCents + unpostedCents;
  const dep = await depositFor(db, reservationId);
  const depositCents = Math.max(0, dep?.heldCents ?? 0);
  const depositCoversCents = dueCents > 0 ? Math.min(depositCents, dueCents) : 0;
  return {
    folioId: folio?.id ?? null, balanceCents, unpostedCents, unpostedNights, dueCents,
    depositCents, depositAuthorizeOnly: dep?.holdPayment?.type === "authorization", depositCoversCents,
    payNowCents: dueCents - depositCoversCents,
  };
}

// ---------------------------------------------------------------- Payments (two-phase)

export interface PayInput {
  folioId: string | null;
  type: "sale" | "authorization" | "capture" | "refund" | "void" | "cash" | "check";
  method: "card" | "cash" | "check";
  purpose: "folio" | "deposit";
  amountCents: number;
  idempotencyKey: string;
  businessDate: string;
  cardBrand?: string | null;
  cardLast4?: string | null;
  parent?: typeof s.paymentTransactions.$inferSelect | null;
  cashShiftId?: string | null;
  reason?: string | null;
  /** Folio posting when approved (null = not on folio, e.g. deposit hold or authorization). */
  folioEntry?: { kind: "payment" | "refund" | "reversal"; code: string; description: string; signedCents: number } | null;
}

/**
 * 1) record a pending transaction (committed), 2) ask the processor,
 * 3) record the answer and post to the folio (committed). A crash between
 * 1 and 3 leaves a "pending" row staff can see, never a silent double charge.
 * Re-sending the same idempotency key returns the first result.
 */
export async function runPayment(db: Db, processor: PaymentProcessor, actor: Actor, p: PayInput, afterApproved?: (tx: Db, txn: typeof s.paymentTransactions.$inferSelect) => Promise<void>) {
  // Phase 1
  const existing = await db.select().from(s.paymentTransactions).where(and(eq(s.paymentTransactions.propertyId, actor.propertyId), eq(s.paymentTransactions.idempotencyKey, p.idempotencyKey)));
  if (existing[0]) {
    const e = existing[0];
    if (e.amountCents !== p.amountCents || e.type !== p.type) throw new HttpError(409, "This request was already used for a different payment. Refresh and try again.");
    return e;
  }
  const [pending] = await db.insert(s.paymentTransactions).values({
    propertyId: actor.propertyId, folioId: p.folioId, type: p.type, status: "pending", amountCents: p.amountCents,
    idempotencyKey: p.idempotencyKey, businessDate: p.businessDate, method: p.method, purpose: p.purpose,
    cardBrand: p.cardBrand ?? null, cardLast4: p.cardLast4 ?? null, parentTransactionId: p.parent?.id ?? null,
    cashShiftId: p.cashShiftId ?? null, reason: p.reason ?? null, cardPresent: p.method === "card",
    mode: processor.mode, createdBy: actor.userId,
  }).returning();

  // Phase 2
  let result: ProcessorResult;
  if (p.method === "card") {
    const req = { idempotencyKey: p.idempotencyKey, amountCents: p.amountCents, cardBrand: p.cardBrand ?? "", cardLast4: p.cardLast4 ?? "", parentReference: p.parent?.processorReference ?? null };
    try {
      result = p.type === "authorization" ? await processor.authorize(req)
        : p.type === "capture" ? await processor.capture(req)
        : p.type === "refund" ? await processor.refund(req)
        : p.type === "void" ? await processor.void(req)
        : await processor.sale(req);
    } catch (e: any) {
      result = { status: "unknown", processorReference: null, authCode: null, responseCode: "ERR", responseMessage: String(e?.message ?? e), token: null };
    }
  } else {
    result = { status: "approved", processorReference: null, authCode: null, responseCode: "00", responseMessage: p.method === "cash" ? "Cash" : "Check", token: null };
  }

  // Phase 3
  return db.transaction(async (tx) => {
    const [txn] = await tx.update(s.paymentTransactions).set({
      status: result.status, processorReference: result.processorReference, authCode: result.authCode,
      responseCode: result.responseCode, responseMessage: result.responseMessage,
      processorResponse: { ...result, token: result.token ? "(stored as token)" : null },
    }).where(eq(s.paymentTransactions.id, pending!.id)).returning();
    await tx.insert(s.paymentTransactionUpdates).values({
      paymentTransactionId: pending!.id, status: result.status, processorReference: result.processorReference,
      responseCode: result.responseCode, responseMessage: result.responseMessage, source: "api_response",
    });
    if (result.status === "approved") {
      if (p.folioEntry && p.folioId) {
        await post(tx, {
          propertyId: actor.propertyId, folioId: p.folioId, kind: p.folioEntry.kind, transactionCode: p.folioEntry.code,
          description: p.folioEntry.description, amountCents: p.folioEntry.signedCents, businessDate: p.businessDate,
          paymentTransactionId: pending!.id, postingKey: `pay:${pending!.id}`, postedBy: actor.userId,
        });
      }
      if (afterApproved) await afterApproved(tx, txn!);
    }
    return txn!;
  });
}

export const cardLabel = (brand?: string | null, last4?: string | null) => `${brand ?? "Card"} ••${last4 ?? ""}`;
export const payCode = (method: string) => (method === "cash" ? "PMT-CASH" : method === "check" ? "PMT-CHECK" : "PMT-CARD");

/** Card money still available to refund/void on a payment (original minus earlier refunds/voids). */
export async function refundableCents(tx: Db, paymentId: string) {
  const [orig] = await tx.select().from(s.paymentTransactions).where(eq(s.paymentTransactions.id, paymentId));
  if (!orig) return 0;
  const [r] = await tx.select({ n: sql<number>`coalesce(sum(${s.paymentTransactions.amountCents}),0)::bigint` }).from(s.paymentTransactions)
    .where(and(eq(s.paymentTransactions.parentTransactionId, paymentId), inArray(s.paymentTransactions.type, ["refund", "void"]), inArray(s.paymentTransactions.status, ["approved", "pending", "unknown"])));
  return orig.amountCents - Number(r?.n ?? 0);
}

/** Open authorization amount on a folio (approved auths minus captures against them). */
export async function openAuthorizations(tx: Db, folioId: string) {
  const auths = await tx.select().from(s.paymentTransactions).where(and(eq(s.paymentTransactions.folioId, folioId), eq(s.paymentTransactions.type, "authorization"), eq(s.paymentTransactions.status, "approved")));
  const out = [];
  for (const a of auths) {
    const [c] = await tx.select({ n: sql<number>`coalesce(sum(${s.paymentTransactions.amountCents}),0)::bigint` }).from(s.paymentTransactions)
      .where(and(eq(s.paymentTransactions.parentTransactionId, a.id), inArray(s.paymentTransactions.type, ["capture", "void"]), eq(s.paymentTransactions.status, "approved")));
    const remaining = a.amountCents - Number(c?.n ?? 0);
    if (remaining > 0) out.push({ auth: a, remainingCents: remaining });
  }
  return out;
}

// ---------------------------------------------------------------- Cash drawer

export async function openShiftFor(tx: Db, propertyId: string, userId: string) {
  const [shift] = await tx.select().from(s.cashShifts).where(and(eq(s.cashShifts.propertyId, propertyId), eq(s.cashShifts.userId, userId), sql`${s.cashShifts.closedAt} is null`));
  return shift ?? null;
}

/** Expected cash in a drawer: float + cash taken − cash paid out. */
export async function expectedCash(tx: Db, shift: typeof s.cashShifts.$inferSelect) {
  const [r] = await tx.select({
    inCents: sql<number>`coalesce(sum(case when ${s.paymentTransactions.type} = 'refund' then 0 else ${s.paymentTransactions.amountCents} end),0)::bigint`,
    outCents: sql<number>`coalesce(sum(case when ${s.paymentTransactions.type} = 'refund' then ${s.paymentTransactions.amountCents} else 0 end),0)::bigint`,
  }).from(s.paymentTransactions)
    .where(and(eq(s.paymentTransactions.cashShiftId, shift.id), eq(s.paymentTransactions.method, "cash"), eq(s.paymentTransactions.status, "approved")));
  return { inCents: Number(r?.inCents ?? 0), outCents: Number(r?.outCents ?? 0), expectedCents: shift.openingFloatCents + Number(r?.inCents ?? 0) - Number(r?.outCents ?? 0) };
}

// ---------------------------------------------------------------- Deposit

/**
 * Gives back what's left of the deposit, the same way it was paid
 * (card → refund to that card, cash → from the clerk's drawer).
 */
export async function returnDepositNow(
  db: Db, processor: PaymentProcessor, actor: Actor, reservationId: string, key: string, businessDate: string,
  requireShift: () => Promise<{ id: string }>, onDone: (tx: Db, amountCents: number, method: string) => Promise<void>,
) {
  const dep = await depositFor(db, reservationId);
  if (!dep || dep.heldCents <= 0 || !dep.holdPayment) return null;
  const hp = dep.holdPayment;
  const shift = hp.method === "cash" ? await requireShift() : null;
  const amount = dep.heldCents;
  // An authorize-only deposit was never charged: release the hold instead of refunding.
  const isHold = hp.type === "authorization";
  return runPayment(db, processor, actor, {
    folioId: null, type: isHold ? "void" : "refund", method: hp.method as "card" | "cash", purpose: "deposit", amountCents: amount, idempotencyKey: key, businessDate,
    cardBrand: hp.cardBrand, cardLast4: hp.cardLast4, parent: hp, cashShiftId: shift?.id ?? null, reason: isHold ? "Deposit hold released" : "Deposit returned", folioEntry: null,
  }, async (tx, t) => {
    await tx.insert(s.depositTransactions).values({ securityDepositId: dep.deposit.id, kind: "return", amountCents: -amount, businessDate, paymentTransactionId: t.id, idempotencyKey: `depret:${key}`, createdBy: actor.userId });
    await tx.update(s.securityDeposits).set({ status: "returned" }).where(eq(s.securityDeposits.id, dep.deposit.id));
    await onDone(tx, amount, hp.method);
  });
}

/**
 * Authorize-only deposit: charge (capture) just what the guest owes, from
 * the hold. The rest of the hold is released afterwards by returnDepositNow.
 */
export async function captureDepositHold(db: Db, processor: PaymentProcessor, actor: Actor, reservationId: string, folioId: string, businessDate: string) {
  const dep = await depositFor(db, reservationId);
  const balance = await folioBalance(db, folioId);
  if (!dep || dep.heldCents <= 0 || balance <= 0 || dep.holdPayment?.type !== "authorization") return null;
  const hp = dep.holdPayment;
  const amount = Math.min(dep.heldCents, balance);
  return runPayment(db, processor, actor, {
    folioId, type: "capture", method: "card", purpose: "folio", amountCents: amount, idempotencyKey: `depcap:${reservationId}:${hp.id}`, businessDate,
    cardBrand: hp.cardBrand, cardLast4: hp.cardLast4, parent: hp,
    folioEntry: { kind: "payment", code: "PMT-CARD", description: `Deposit hold charged ${cardLabel(hp.cardBrand, hp.cardLast4)}`, signedCents: -amount },
  }, async (tx, t) => {
    await tx.insert(s.depositTransactions).values({ securityDepositId: dep.deposit.id, kind: "apply_to_folio", amountCents: -amount, businessDate, paymentTransactionId: t.id, idempotencyKey: `depcap:${t.id}`, createdBy: actor.userId });
    await tx.update(s.securityDeposits).set({ status: amount === dep.heldCents ? "applied" : "partially_returned" }).where(eq(s.securityDeposits.id, dep.deposit.id));
  });
}

/** Uses a charged (card sale or cash) deposit to pay what the guest owes. Returns the amount applied. */
export async function applyDepositToFolio(tx: Db, actor: Actor, reservationId: string, folioId: string, businessDate: string) {
  const dep = await depositFor(tx, reservationId);
  const balance = await folioBalance(tx, folioId);
  if (!dep || dep.heldCents <= 0 || balance <= 0 || dep.holdPayment?.type === "authorization") return 0;
  const amount = Math.min(dep.heldCents, balance);
  const entry = await post(tx, {
    propertyId: actor.propertyId, folioId, kind: "payment", transactionCode: "DEP-APPLY", description: "Security deposit applied",
    amountCents: -amount, businessDate, postingKey: `depapply:${reservationId}:${dep.transactions.length}`, postedBy: actor.userId,
  });
  if (!entry) return 0;
  await tx.insert(s.depositTransactions).values({
    securityDepositId: dep.deposit.id, kind: "apply_to_folio", amountCents: -amount, businessDate, folioEntryId: entry.id,
    idempotencyKey: `depapply:${entry.id}`, createdBy: actor.userId,
  });
  await tx.update(s.securityDeposits).set({ status: amount === dep.heldCents ? "applied" : "partially_returned" }).where(eq(s.securityDeposits.id, dep.deposit.id));
  return amount;
}

export async function depositFor(tx: Db, reservationId: string) {
  const [dep] = await tx.select().from(s.securityDeposits).where(eq(s.securityDeposits.reservationId, reservationId));
  if (!dep) return null;
  const txns = await tx.select().from(s.depositTransactions).where(eq(s.depositTransactions.securityDepositId, dep.id)).orderBy(asc(s.depositTransactions.createdAt));
  const heldCents = txns.reduce((a, t) => a + t.amountCents, 0);
  const holdTxn = txns.find((t) => t.kind === "hold");
  const [holdPayment] = holdTxn?.paymentTransactionId ? await tx.select().from(s.paymentTransactions).where(eq(s.paymentTransactions.id, holdTxn.paymentTransactionId)) : [];
  return { deposit: dep, heldCents, transactions: txns, holdPayment: holdPayment ?? null };
}
