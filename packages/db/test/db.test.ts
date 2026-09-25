/**
 * Runs the real migrations in an in-memory Postgres (PGlite) and proves the
 * database itself blocks unsafe changes. No Postgres install needed.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { connectPglite } from "../src/index.js";
import { seed, TAX_RULES } from "../src/seed.js";

// Same migration path the app uses at startup.
const db = await connectPglite();
const pg = db.$client;

const one = async (q: string, p: unknown[] = []) => (await pg.query<any>(q, p)).rows[0];
const rejects = (fn: () => Promise<unknown>, pattern: RegExp) => assert.rejects(fn, pattern);

let propertyId: string;
let roomTypeId: string;
let roomId: string;
let ratePlanId: string;
let guestId: string;

before(async () => {
  const res = await seed(db);
  assert.equal(res.skipped, false);
  propertyId = res.skipped ? "" : res.propertyId;
  roomTypeId = (await one(`select id from room_types where code='QBSK'`)).id;
  roomId = (await one(`select id from rooms where number='307'`)).id;
  ratePlanId = (await one(`select id from rate_plans where code='BAR'`)).id;
  guestId = (await one(`insert into guests(property_id,first_name,last_name) values($1,'Test','Guest') returning id`, [propertyId])).id;
});

const mkRes = (conf: string) =>
  one(
    `insert into reservations(property_id,confirmation_number,primary_guest_id,arrival_date,departure_date)
     values($1,$2,$3,'2026-10-01','2026-10-05') returning id`,
    [propertyId, conf, guestId],
  );
const addRoom = (resId: string, start: string, end: string) =>
  pg.query(
    `insert into reservation_rooms(reservation_id,room_type_id,rate_plan_id,room_id,start_date,end_date)
     values($1,$2,$3,$4,$5,$6)`,
    [resId, roomTypeId, ratePlanId, roomId, start, end],
  );

describe("seed data", () => {
  it("loads WELHAZ with owner-editable defaults", async () => {
    const p = await one(`select * from properties where code='WELHAZ'`);
    assert.equal(p.overbooking_enabled, false);
    assert.equal(Number(p.security_deposit_cents), 10000);
    assert.equal(p.deposit_return_policy, "after_checkout");
  });

  it("loads the 4 Jonas tax codes totalling 22.238%", async () => {
    const rows = (await pg.query<any>(`select code, rate_percent from tax_rules order by sort_order`)).rows;
    assert.deepEqual(rows.map((r) => r.code), TAX_RULES.map((t) => t.code));
    const total = rows.reduce((sum, r) => sum + Number(r.rate_percent), 0);
    assert.equal(total.toFixed(3), "22.238");
  });

  it("loads the Jonas room list: 72 rooms by type", async () => {
    const rows = (await pg.query<any>(
      `select rt.code, count(*)::int n from rooms r join room_types rt on rt.id = r.room_type_id group by rt.code`,
    )).rows;
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.code, r.n])), { DQBSK: 20, QBSK: 47, QBSKA: 4, PQSK: 1 });
    assert.equal((await one(`select count(*)::int n from rooms where number='216'`)).n, 1);
    assert.equal((await one(`select rt.code from rooms r join room_types rt on rt.id=r.room_type_id where number='314'`)).code, "PQSK");
    assert.equal(Number((await one(`select count(*) c from roles`)).c), 6);
  });

  it("exempts all 4 taxes from night 31, with no refund of nights 1–30", async () => {
    const rows = (await pg.query<any>(`select exempt_after_nights, exemption_retroactive from tax_rules`)).rows;
    assert.ok(rows.every((r) => r.exempt_after_nights === 30 && r.exemption_retroactive === false));
  });

  it("sets up nightly (1–6), weekly (7–29) and monthly (30+) rate codes and pick-lists", async () => {
    const plans = (await pg.query<any>(`select code, min_nights, max_nights, auto_select from rate_plans order by sort_order`)).rows;
    assert.deepEqual(plans.map((p) => [p.code, p.min_nights, p.max_nights, p.auto_select]), [["BAR", 1, 6, true], ["WEEKLY", 7, 29, true], ["MONTHLY", 30, null, true]]);
    assert.equal((await one(`select count(*)::int n from rate_plan_prices`)).n, 4);
    assert.ok((await one(`select count(*)::int n from lookup_values where list='market' and code='CorpBus'`)).n === 1);
  });

  it("is safe to run twice", async () => {
    assert.equal((await seed(db)).skipped, true);
  });
});

describe("rooms and inventory", () => {
  it("blocks double-booking a room but allows back-to-back stays", async () => {
    const r1 = await mkRes("C1");
    const r2 = await mkRes("C2");
    await addRoom(r1.id, "2026-10-01", "2026-10-05");
    await rejects(() => addRoom(r2.id, "2026-10-03", "2026-10-06"), /reservation_rooms_no_overlap/);
    await addRoom(r2.id, "2026-10-05", "2026-10-07");
  });

  it("blocks selling more rooms than available", async () => {
    await pg.query(
      `insert into room_type_inventory(property_id,room_type_id,stay_date,physical_rooms,sold) values($1,$2,'2026-10-01',1,1)`,
      [propertyId, roomTypeId],
    );
    await rejects(
      () => pg.query(`update room_type_inventory set sold=2 where room_type_id=$1`, [roomTypeId]),
      /no_oversell/,
    );
  });
});

describe("folio ledger", () => {
  let folioId: string;
  const post = (key: string, amount: number) =>
    one(
      `insert into folio_entries(property_id,folio_id,kind,transaction_code,description,amount_cents,business_date,posting_key)
       values($1,$2,'room','RM','Room',$3,'2026-10-01',$4) returning id`,
      [propertyId, folioId, amount, key],
    );

  it("never double-posts, edits or deletes charges", async () => {
    const res = await mkRes("F1");
    folioId = (await one(`insert into folios(property_id,folio_number,reservation_id) values($1,'F1',$2) returning id`, [propertyId, res.id])).id;
    const e = await post("audit:2026-10-01:rm:1", 6000);
    await rejects(() => post("audit:2026-10-01:rm:1", 6000), /posting_key_uq/);
    await rejects(() => pg.query(`update folio_entries set amount_cents=1 where id=$1`, [e.id]), /append-only/);
    await rejects(() => pg.query(`delete from folio_entries where id=$1`, [e.id]), /append-only/);
    await post("reversal:1", -6000);
  });

  it("blocks posting to a closed folio", async () => {
    await pg.query(`update folios set status='closed' where id=$1`, [folioId]);
    await rejects(() => post("late:1", 500), /not open/);
  });
});

describe("payments", () => {
  it("never stores a card number", async () => {
    await rejects(
      () => pg.query(`insert into payment_methods(property_id,processor_token,last4) values($1,'4111111111111111','1111')`, [propertyId]),
      /token_not_pan/,
    );
    await pg.query(`insert into payment_methods(property_id,processor_token,brand,last4) values($1,'tok_8f3a2c','VISA','1111')`, [propertyId]);
  });

  it("is idempotent and locked once final", async () => {
    const ins = () =>
      one(
        `insert into payment_transactions(property_id,type,status,amount_cents,idempotency_key,business_date)
         values($1,'sale','pending',6000,'k1','2026-10-01') returning id`,
        [propertyId],
      );
    const tx = await ins();
    await rejects(ins, /idem_uq/);
    await pg.query(`update payment_transactions set status='approved', auth_code='A1' where id=$1`, [tx.id]);
    await rejects(() => pg.query(`update payment_transactions set amount_cents=1 where id=$1`, [tx.id]), /immutable/);
    await rejects(() => pg.query(`update payment_transactions set status='declined' where id=$1`, [tx.id]), /is final/);
    await rejects(() => pg.query(`delete from payment_transactions where id=$1`, [tx.id]), /cannot be deleted/);
  });
});

describe("accounting and SHR", () => {
  it("rejects unbalanced journal entries", async () => {
    const acct = async (code: string, type: string) =>
      (await one(`insert into gl_accounts(property_id,code,name,type) values($1,$2,$2,$3) returning id`, [propertyId, code, type])).id;
    const ar = await acct("1200", "asset");
    const rev = await acct("4000", "revenue");
    const journal = (ref: string, credit: number) =>
      pg.transaction(async (t) => {
        const je = (await t.query<any>(
          `insert into journal_entries(property_id,business_date,source,source_ref) values($1,'2026-10-01','night_audit',$2) returning id`,
          [propertyId, ref],
        )).rows[0];
        await t.query(`insert into journal_lines(journal_entry_id,gl_account_id,debit_cents) values($1,$2,6000)`, [je.id, ar]);
        await t.query(`insert into journal_lines(journal_entry_id,gl_account_id,credit_cents) values($1,$2,$3)`, [je.id, rev, credit]);
      });
    await rejects(() => journal("a1", 5000), /out of balance/);
    await journal("a2", 6000);
  });

  it("processes each SHR message only once", async () => {
    const ins = () =>
      pg.query(
        `insert into crs_messages(property_id,direction,message_type,external_message_id,status,payload)
         values($1,'inbound','res_new','SHR-1','received','{}')`,
        [propertyId],
      );
    await ins();
    await rejects(ins, /crs_messages_ext_uq/);
  });
});
