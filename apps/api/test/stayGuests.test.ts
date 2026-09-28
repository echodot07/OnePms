/**
 * Additional guests on a reservation: added from a reviewed ID scan plus a
 * photo, checked like any scan (expired, do-not-rent…), removable with a
 * reason, and everything in the change history.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);
const PHOTO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
let res: string;

const scan = async (fields: Record<string, string>) => {
  const r = await call("POST", "/api/id-scans", { source: "manual", fields: { idType: "DL", issuingRegion: "MO", ...fields }, reservationId: res }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

describe("additional guests (ID scan + photo)", () => {
  before(async () => {
    const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const r = await call("POST", "/api/reservations", {
      guest: { firstName: "Main", lastName: "Booker" }, arrivalDate: BD, departureDate: "2026-10-03", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "walk_in",
    }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    res = r.body.id;
  });

  it("adds a guest from a reviewed ID with a photo", async () => {
    const s = await scan({ firstName: "Sam", lastName: "Sharer", dateOfBirth: "1990-04-02", expiresOn: "2030-01-01", idNumber: "S123456789" });
    const r = await call("POST", `/api/reservations/${res}/guests`, { idScanId: s.id, fields: { firstName: "Sam", lastName: "Sharer" }, photoDataUrl: PHOTO }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const list = (await call("GET", `/api/reservations/${res}/guests`, undefined, owner)).body;
    assert.equal(list.guests.length, 2);
    assert.equal(list.guests[0].primary, true);
    const sam = list.guests[1];
    assert.equal(sam.firstName, "Sam");
    assert.equal(sam.hasPhoto, true);
    assert.equal(sam.idOnFile, true);
    assert.equal(list.inRoom, 2);
    assert.equal(list.booked.adults, 1, "occupancy isn't changed automatically");
    const photo = await call("GET", `/api/guests/${sam.guestId}/photo`, undefined, owner);
    assert.equal(photo.status, 200);
    const scanRow = (await pg.query(`select status, guest_id from id_scans where id = $1`, [s.id])).rows[0];
    assert.deepEqual(scanRow, { status: "approved", guest_id: sam.guestId });
    const ev = (await pg.query(`select event_type from reservation_events where reservation_id = $1 and event_type = 'guest_added'`, [res])).rows;
    assert.equal(ev.length, 1);
    assert.equal((await pg.query(`select count(*)::int n from audit_log where action = 'reservation.guest_added'`)).rows[0].n, 1);
  });

  it("an expired ID needs the manager's OK; the same scan can't be used twice", async () => {
    const s = await scan({ firstName: "Old", lastName: "Card", dateOfBirth: "1980-01-01", expiresOn: "2020-01-01", idNumber: "X999" });
    const refused = await call("POST", `/api/reservations/${res}/guests`, { idScanId: s.id, fields: {} }, owner);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /expired/);
    const ok = await call("POST", `/api/reservations/${res}/guests`, { idScanId: s.id, fields: {}, acknowledgeWarnings: true }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await call("POST", `/api/reservations/${res}/guests`, { idScanId: s.id, fields: {} }, owner)).status, 409);
  });

  it("removing a guest needs a reason and keeps the record", async () => {
    const list = (await call("GET", `/api/reservations/${res}/guests`, undefined, owner)).body;
    const old = list.guests.find((g: any) => g.firstName === "Old");
    assert.equal((await call("POST", `/api/reservations/${res}/guests/${old.id}/remove`, { reason: "" }, owner)).status, 400);
    assert.equal((await call("POST", `/api/reservations/${res}/guests/${old.id}/remove`, { reason: "Left early" }, owner)).status, 200);
    const after = (await call("GET", `/api/reservations/${res}/guests`, undefined, owner)).body;
    assert.equal(after.inRoom, 2);
    assert.equal(after.guests.find((g: any) => g.id === old.id).removeReason, "Left early");
  });

  it("any guest's photo can be taken or replaced", async () => {
    const list = (await call("GET", `/api/reservations/${res}/guests`, undefined, owner)).body;
    const booker = list.guests[0];
    assert.equal(booker.hasPhoto, false);
    assert.equal((await call("POST", `/api/guests/${booker.guestId}/photo`, { dataUrl: PHOTO }, owner)).status, 200);
    assert.equal((await call("GET", `/api/reservations/${res}/guests`, undefined, owner)).body.guests[0].hasPhoto, true);
    assert.equal((await call("POST", `/api/guests/${booker.guestId}/photo`, { dataUrl: "data:text/plain;base64,aGk=" }, owner)).status, 400);
  });
});
