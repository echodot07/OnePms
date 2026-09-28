import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);

describe("adjustment sent back to the card it was charged on", () => {
  let folioId = "";
  let chargeId = "";
  let paymentId = "";
  let n = 0;
  const key = () => `adj-refund-${++n}-${Date.now()}`;
  before(async () => {
    const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
    const r = await call("POST", "/api/reservations", {
      guest: { firstName: "Adj", lastName: "Refund" }, arrivalDate: BD, departureDate: "2026-10-03", roomTypeId: types.QBSK, roomId: rooms["110"],
      adults: 1, children: 0, channel: "walk_in", checkInNow: true,
    }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const f = (await call("GET", `/api/reservations/${r.body.id}/folio`, undefined, owner)).body;
    folioId = f.folio.id;
    const code = f.chargeCodes[0].code;
    assert.equal((await call("POST", `/api/folios/${folioId}/charges`, { code, amountCents: 4000, description: "Late checkout", idempotencyKey: key() }, owner)).status, 200);
    chargeId = (await call("GET", `/api/reservations/${r.body.id}/folio`, undefined, owner)).body.entries.find((e: any) => e.amountCents === 4000).id;
    const pay = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: 4000, idempotencyKey: key() }, owner);
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    paymentId = pay.body.paymentId;
  });
  const balance = async () => Number((await pg.query(`select coalesce(sum(amount_cents),0)::int b from folio_entries where folio_id = $1`, [folioId])).rows[0].b);

  it("can't send back more than the card paid; nothing is adjusted then", async () => {
    const before = await balance();
    const r = await call("POST", `/api/folio-entries/${chargeId}/adjust`, { amountCents: 4000, reason: "test too much", idempotencyKey: key(), refundToPaymentId: "00000000-0000-4000-8000-000000000000" }, owner);
    assert.equal(r.status, 400);
    assert.equal(await balance(), before);
  });

  it("takes money off the charge and refunds it to the same card", async () => {
    const before = await balance();
    const r = await call("POST", `/api/folio-entries/${chargeId}/adjust`, { amountCents: 1500, reason: "guest complaint", idempotencyKey: key(), refundToPaymentId: paymentId }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.refund.status, "approved");
    assert.equal(r.body.refund.amountCents, 1500);
    assert.equal(r.body.refund.card, "VISA ••4242");
    const [refund] = (await pg.query(`select type, card_last4, parent_transaction_id from payment_transactions where id = $1`, [r.body.refund.paymentId])).rows;
    assert.deepEqual(refund, { type: "refund", card_last4: "4242", parent_transaction_id: paymentId });
    // −15.00 adjustment and +15.00 refund: the folio balance doesn't move, the guest gets the money back.
    assert.equal(await balance(), before);
    const f = (await call("GET", `/api/folios/${folioId}`, undefined, owner)).body;
    const p = (f.payments ?? []).find((x: any) => x.id === paymentId);
    if (p) assert.equal(p.refundableCents, 2500);
  });

  it("without the card option it stays a credit on the folio", async () => {
    const before = await balance();
    const r = await call("POST", `/api/folio-entries/${chargeId}/adjust`, { amountCents: 500, reason: "goodwill", idempotencyKey: key() }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.refund, undefined);
    assert.equal(await balance(), before - 500);
  });
});
