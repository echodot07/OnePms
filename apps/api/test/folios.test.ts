import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);

let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
let keyN = 0;
const key = () => `test-key-${++keyN}-${Date.now()}`;

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
});

const walkIn = async (room: string, departureDate: string, bd = BD) => {
  const r = await call("POST", "/api/reservations", {
    guest: { firstName: "Folio", lastName: `Guest${room}` }, arrivalDate: bd, departureDate, roomTypeId: types.QBSK,
    roomId: rooms[room], adults: 1, children: 0, channel: "walk_in", checkInNow: true,
  }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};
const folio = async (resId: string) => (await call("GET", `/api/reservations/${resId}/folio`, undefined, owner)).body;
const pay = (folioId: string, body: object) => call("POST", `/api/folios/${folioId}/payments`, { idempotencyKey: key(), ...body }, owner);
const closeDay = () => call("POST", "/api/night-audit/close-day", {}, owner);
const card = { method: "card", cardBrand: "VISA", cardLast4: "4242" };

describe("folio, deposit and night posting", () => {
  let res: string;
  let f: any;

  it("walk-in gets an empty folio", async () => {
    res = await walkIn("105", "2026-10-04");
    f = await folio(res);
    assert.equal(f.balanceCents, 0);
    assert.equal(f.deposit.status, "not_collected");
    assert.equal(f.deposit.requiredCents, 10000);
  });

  it("collects the $100 deposit on a card (not on the folio)", async () => {
    const r = await call("POST", `/api/reservations/${res}/deposit`, { ...card, idempotencyKey: key() }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    f = await folio(res);
    assert.equal(f.deposit.heldCents, 10000);
    assert.equal(f.balanceCents, 0);
    assert.equal((await call("POST", `/api/reservations/${res}/deposit`, { ...card, idempotencyKey: key() }, owner)).status, 409);
  });

  it("posts a pet fee, reverses it once, never edits it", async () => {
    assert.equal((await call("POST", `/api/folios/${f.folio.id}/charges`, { code: "PET", amountCents: 2500, idempotencyKey: key() }, owner)).status, 200);
    f = await folio(res);
    assert.equal(f.balanceCents, 2500);
    const pet = f.entries.find((e: any) => e.transactionCode === "PET");
    assert.equal((await call("POST", `/api/folio-entries/${pet.id}/reverse`, { reason: "posted by mistake" }, owner)).status, 200);
    assert.equal((await call("POST", `/api/folio-entries/${pet.id}/reverse`, { reason: "again" }, owner)).status, 409);
    f = await folio(res);
    const rev = f.entries.find((e: any) => e.kind === "reversal");
    assert.equal((await call("POST", `/api/folio-entries/${rev.id}/reverse`, { reason: "undo" }, owner)).status, 400);
    assert.equal(f.balanceCents, 0);
  });

  it("close day posts night 1: $75 room + $16.68 tax, and a balanced journal", async () => {
    const r = await closeDay();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.summary.postedTonight.roomCents, 7500);
    assert.equal(r.body.summary.postedTonight.taxCents, 1668);
    f = await folio(res);
    assert.equal(f.balanceCents, 9168);
    assert.equal(f.entries.filter((e: any) => e.kind === "tax").length, 4);
    const j = (await pg.query(`select sum(debit_cents) d, sum(credit_cents) c from journal_lines jl join journal_entries je on je.id = jl.journal_entry_id where je.business_date = $1`, [BD])).rows[0];
    assert.equal(Number(j.d), Number(j.c));
    assert.ok(Number(j.d) > 0);
  });

  it("deposit covers the balance at early check-out; the rest goes back to the card", async () => {
    const r = await call("POST", `/api/reservations/${res}/check-out`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    f = await folio(res);
    assert.equal(f.balanceCents, 0);
    assert.equal(f.folio.status, "closed");
    assert.deepEqual(f.deposit.transactions.map((t: any) => [t.kind, t.amountCents]), [["hold", 10000], ["apply_to_folio", -9168], ["return", -832]]);
    assert.equal(f.deposit.heldCents, 0);
  });

  it("closed folio takes no more charges", async () => {
    const r = await call("POST", `/api/folios/${f.folio.id}/charges`, { code: "PET", amountCents: 100, idempotencyKey: key() }, owner);
    assert.equal(r.status, 409);
  });
});

describe("authorize-only deposit", () => {
  it("holds $100 without charging; at checkout charges only what's owed and releases the rest", async () => {
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const res = await walkIn("110", "2026-10-20", bd);
    const r = await call("POST", `/api/reservations/${res}/deposit`, { method: "card_auth", cardBrand: "AMEX", cardLast4: "1005", idempotencyKey: key() }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    let f = await folio(res);
    assert.equal(f.deposit.heldCents, 10000);
    assert.equal(f.deposit.authorizeOnly, true);
    assert.equal(f.balanceCents, 0, "a hold is not a payment");
    // Same-day stay pays one night: $91.68.
    const out = await call("POST", `/api/reservations/${res}/check-out`, {}, owner);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    f = await folio(res);
    assert.equal(f.balanceCents, 0);
    assert.deepEqual(f.deposit.transactions.map((t: any) => [t.kind, t.amountCents]), [["hold", 10000], ["apply_to_folio", -9168], ["return", -832]]);
    assert.deepEqual(f.payments.map((p: any) => `${p.type}:${p.amountCents}`).sort(), ["authorization:10000", "capture:9168", "void:832"]);
  });

  it("if the guest owes more than the hold, the hold is charged and the rest is still due", async () => {
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const res = await walkIn("111", "2026-10-20", bd);
    await call("POST", `/api/reservations/${res}/deposit`, { method: "card_auth", cardBrand: "VISA", cardLast4: "4242", idempotencyKey: key() }, owner);
    let f = await folio(res);
    await call("POST", `/api/folios/${f.folio.id}/charges`, { code: "LATE", amountCents: 3000, idempotencyKey: key() }, owner);
    const out = await call("POST", `/api/reservations/${res}/check-out`, {}, owner);
    assert.equal(out.status, 409);
    assert.match(out.body.error, /Balance due: \$21\.68/);
    f = await folio(res);
    await pay(f.folio.id, { ...card, amountCents: 2168 });
    assert.equal((await call("POST", `/api/reservations/${res}/check-out`, {}, owner)).status, 200);
  });
});

describe("payments", () => {
  let res: string;
  let f: any;

  before(async () => {
    res = await walkIn("106", "2026-10-06", "2026-10-02");
    await call("POST", `/api/folios/${(await folio(res)).folio.id}/charges`, { code: "MISC", amountCents: 20000, idempotencyKey: key() }, owner);
    f = await folio(res);
  });

  it("declined card: nothing posted", async () => {
    const r = await pay(f.folio.id, { ...card, cardLast4: "0002", amountCents: 5000 });
    assert.equal(r.status, 402);
    assert.equal((await folio(res)).balanceCents, 20000);
  });

  it("same request sent twice charges once", async () => {
    const k = key();
    const a = await call("POST", `/api/folios/${f.folio.id}/payments`, { ...card, amountCents: 3000, idempotencyKey: k }, owner);
    const b = await call("POST", `/api/folios/${f.folio.id}/payments`, { ...card, amountCents: 3000, idempotencyKey: k }, owner);
    assert.equal(a.body.paymentId, b.body.paymentId);
    assert.equal((await folio(res)).balanceCents, 17000);
  });

  it("cash needs an open drawer; drawer balances at close", async () => {
    assert.equal((await pay(f.folio.id, { method: "cash", amountCents: 5000 })).status, 409);
    assert.equal((await call("POST", "/api/cash-shift/open", { drawerName: "Front Desk 1", openingFloatCents: 10000 }, owner)).status, 200);
    assert.equal((await pay(f.folio.id, { method: "cash", amountCents: 5000 })).status, 200);
    const shift = (await call("GET", "/api/cash-shift", undefined, owner)).body;
    assert.equal(shift.totals.expectedCents, 15000);
  });

  it("refunds part of a card payment, never more than was paid", async () => {
    const r = await pay(f.folio.id, { ...card, amountCents: 4000 });
    const tooMuch = await call("POST", `/api/payments/${r.body.paymentId}/refund`, { amountCents: 4001, reason: "test", idempotencyKey: key() }, owner);
    assert.equal(tooMuch.status, 400);
    assert.equal((await call("POST", `/api/payments/${r.body.paymentId}/refund`, { amountCents: 1000, reason: "goodwill", idempotencyKey: key() }, owner)).status, 200);
    // 20000 − 3000 − 5000 − 4000 + 1000
    assert.equal((await folio(res)).balanceCents, 9000);
    // Partly refunded → can't be voided anymore.
    assert.equal((await call("POST", `/api/payments/${r.body.paymentId}/void`, { reason: "oops", idempotencyKey: key() }, owner)).status, 409);
  });

  it("voids today's card payment and puts the balance back", async () => {
    const r = await pay(f.folio.id, { ...card, amountCents: 2000 });
    assert.equal((await call("POST", `/api/payments/${r.body.paymentId}/void`, { reason: "wrong card", idempotencyKey: key() }, owner)).status, 200);
    assert.equal((await folio(res)).balanceCents, 9000);
  });

  it("authorize, then capture against it", async () => {
    const a = await call("POST", `/api/folios/${f.folio.id}/authorize`, { cardBrand: "MC", cardLast4: "5454", amountCents: 9000, idempotencyKey: key() }, owner);
    assert.equal(a.status, 200);
    assert.equal((await folio(res)).authorizedCents, 9000);
    const c = await pay(f.folio.id, { method: "card", cardBrand: "MC", cardLast4: "5454", amountCents: 9000, useAuthorizationId: a.body.paymentId });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const after = await folio(res);
    assert.equal(after.balanceCents, 0);
    assert.equal(after.authorizedCents, 0);
  });

  it("drawer shortage needs a manager note", async () => {
    // Owner has cash.variance, but still must explain.
    assert.equal((await call("POST", "/api/cash-shift/close", { countedCashCents: 14000 }, owner)).status, 400);
    const r = await call("POST", "/api/cash-shift/close", { countedCashCents: 14000, note: "Gave change twice" }, owner);
    assert.equal(r.status, 200);
    assert.equal(r.body.varianceCents, -1000);
  });

  it("posted money can't be edited in the database", async () => {
    await assert.rejects(pg.query(`update folio_entries set amount_cents = 1 where folio_id = $1`, [f.folio.id]), /append-only/);
    await assert.rejects(pg.query(`update payment_transactions set card_last4 = '1111' where folio_id = $1 and status = 'approved'`, [f.folio.id]), /immutable/);
  });
});

describe("same-day stay and long stays", () => {
  it("in and out the same day still pays one night", async () => {
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const res = await walkIn("107", "2026-10-09", bd);
    const f0 = await folio(res);
    const blocked = await call("POST", `/api/reservations/${res}/check-out`, {}, owner);
    assert.match(blocked.body.error, /Balance due: \$91\.68/);
    await pay(f0.folio.id, { ...card, amountCents: 9168 });
    assert.equal((await call("POST", `/api/reservations/${res}/check-out`, {}, owner)).status, 200);
  });

  it("night 31 onward is posted without tax (and recorded as exempt)", async () => {
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const res = await walkIn("108", "2026-11-15", bd);
    for (let i = 0; i < 31; i++) {
      // Guests from earlier tests that are due out must leave first.
      const due = (await call("GET", "/api/reservations?view=departures", undefined, owner)).body.rows.filter((r: any) => r.id !== res);
      for (const d of due) {
        const fd = await folio(d.id);
        if (fd.balanceCents > 0) await pay(fd.folio.id, { ...card, amountCents: fd.balanceCents });
        await call("POST", `/api/reservations/${d.id}/check-out`, {}, owner);
      }
      const r = await closeDay();
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const f = await folio(res);
    const nights = f.entries.filter((e: any) => e.transactionCode === "RM");
    assert.equal(nights.length, 31);
    const taxedDates = new Set(f.entries.filter((e: any) => e.kind === "tax").map((e: any) => e.stayDate));
    assert.equal(taxedDates.size, 30);
    const exempt = (await pg.query(`select count(*)::int n from tax_transactions where is_exempt`)).rows[0].n;
    assert.equal(exempt, 4);
  });
});

describe("processor with no answer", () => {
  it("marks the payment unknown and blocks close day until resolved", async () => {
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const res = await walkIn("109", "2026-12-30", bd);
    const f = await folio(res);
    await call("POST", `/api/folios/${f.folio.id}/charges`, { code: "MISC", amountCents: 1000, idempotencyKey: key() }, owner);
    const r = await pay(f.folio.id, { ...card, cardLast4: "0119", amountCents: 1000 });
    assert.equal(r.status, 504);
    assert.equal((await folio(res)).balanceCents, 1000);
    const audit = (await call("GET", "/api/night-audit", undefined, owner)).body;
    assert.equal(audit.checks.find((c: any) => c.key === "payments").ok, false);
  });
});
