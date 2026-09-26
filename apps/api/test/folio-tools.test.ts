import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);
let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
let keyN = 0;
const key = () => `tools-key-${++keyN}-${Date.now()}`;
const folio = async (resId: string) => (await call("GET", `/api/reservations/${resId}/folio`, undefined, owner)).body;
const walkIn = async (last: string, room: string) => {
  const r = await call("POST", "/api/reservations", {
    guest: { firstName: "Tool", lastName: last }, arrivalDate: BD, departureDate: "2026-10-05", roomTypeId: types.QBSK, roomId: rooms[room],
    adults: 1, children: 0, channel: "walk_in", checkInNow: true,
  }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};

describe("folio tools: adjustment, transfer, payment calculator", () => {
  let a = "", b = "";
  before(async () => {
    types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
    a = await walkIn("Adams", "105");
    b = await walkIn("Baker", "107");
    const c = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(c.status, 200, JSON.stringify(c.body));
  });

  it("calculator data: nights not charged yet, with tax", async () => {
    const f = await folio(b);
    assert.equal(f.balanceCents, 9168);
    assert.deepEqual(f.upcomingNights.map((n: any) => n.date), ["2026-10-02", "2026-10-03", "2026-10-04"]);
    assert.ok(f.upcomingNights.every((n: any) => n.rateCents === 7500 && n.taxCents === 1668));
  });

  it("adjusting a room night takes the matching tax off too", async () => {
    const f = await folio(a);
    const room = f.entries.find((e: any) => e.kind === "room");
    const r = await call("POST", `/api/folio-entries/${room.id}/adjust`, { amountCents: 2500, reason: "noise complaint", idempotencyKey: key() }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.taxCents, 250 + 125 + 94 + 88);
    const g = await folio(a);
    assert.equal(g.balanceCents, 9168 - 2500 - 557);
    assert.equal(g.entries.find((e: any) => e.id === room.id).remainingCents, 5000);
    assert.equal(g.entries.find((e: any) => e.id === room.id).isReversed, false);
    const tax = (await pg.query(`select sum(tax_amount_cents)::int t from tax_transactions`)).rows[0].t;
    assert.equal(tax, 1668 * 2 - 557, "tax report sees the lower tax");
  });

  it("can't take off more than is left; reversal takes only what's left", async () => {
    const room = (await folio(a)).entries.find((e: any) => e.kind === "room" && !e.reversesEntryId);
    const over = await call("POST", `/api/folio-entries/${room.id}/adjust`, { amountCents: 6000, reason: "too much", idempotencyKey: key() }, owner);
    assert.equal(over.status, 400);
    assert.match(over.body.error ?? over.body.message, /\$50\.00/);
    const rev = await call("POST", `/api/folio-entries/${room.id}/reverse`, { reason: "comped" }, owner);
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    const g = await folio(a);
    assert.equal(g.entries.find((e: any) => e.id === room.id).remainingCents, 0);
    assert.equal(g.balanceCents, 1111);
  });

  it("transfers what one guest owes to another guest's folio", async () => {
    const fa = await folio(a);
    const too = await call("POST", `/api/folios/${fa.folio.id}/transfer`, { toReservationId: b, amountCents: 5000, reason: "friend pays", idempotencyKey: key() }, owner);
    assert.equal(too.status, 400);
    const k = key();
    const r = await call("POST", `/api/folios/${fa.folio.id}/transfer`, { toReservationId: b, amountCents: 1111, reason: "friend pays", idempotencyKey: k }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const again = await call("POST", `/api/folios/${fa.folio.id}/transfer`, { toReservationId: b, amountCents: 1111, reason: "friend pays", idempotencyKey: k }, owner);
    assert.equal(again.body.duplicate, true, "same key never moves money twice");
    assert.equal((await folio(a)).balanceCents, 0);
    const fb = await folio(b);
    assert.equal(fb.balanceCents, 9168 + 1111);
    assert.match(fb.entries.at(-1).description, /Transfer from Tool Adams, room 105/);
    assert.equal((await call("POST", `/api/folios/${fa.folio.id}/transfer`, { toReservationId: a, amountCents: 1, reason: "self", idempotencyKey: key() }, owner)).status, 400);
  });

  it("the day's journal still balances", async () => {
    const c = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const j = (await pg.query(`select sum(debit_cents)::bigint d, sum(credit_cents)::bigint c from journal_lines jl join journal_entries je on je.id = jl.journal_entry_id where je.business_date = '2026-10-02'`)).rows[0];
    assert.equal(Number(j.d), Number(j.c));
  });
});
