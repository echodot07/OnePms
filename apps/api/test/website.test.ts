/**
 * Hotel website + booking engine: page hidden until published, live prices
 * with tax, booking without a card (online card capture is off until the
 * official Shift4 PMS tokenization is certified), price-change guard,
 * confirmation email, staff notification, photos.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import type { MailMessage } from "../src/integrations/email.js";

const sent: MailMessage[] = [];
const { call, owner, pg } = await testHotel("2026-10-01", { platformMailer: { label: "test", send: async (m) => { sent.push(m); } } });
let slug: string;
const pub = (path: string, body?: object) => call(body ? "POST" : "GET", `/api/public/hotels/${slug}${path}`, body);
const guest = { firstName: "Web", lastName: "Guest", email: "web.guest@example.com", phone: "+1 555 010 2000" };

describe("Website & booking engine", () => {
  it("each hotel gets a web address; hidden until published", async () => {
    const w = (await call("GET", "/api/website", undefined, owner)).body;
    slug = w.site.slug;
    assert.match(slug, /^[a-z0-9-]+$/);
    assert.equal(w.site.published, false);
    assert.equal((await pub("")).status, 404);
    const r = await call("PUT", "/api/website", { published: true, cardRequired: false, headline: "Near the airport", amenities: ["Free Wi-Fi", "Pool"] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const page = (await pub("")).body;
    assert.equal(page.headline, "Near the airport");
    assert.deepEqual(page.amenities, ["Free Wi-Fi", "Pool"]);
    assert.equal(page.booking.enabled, true);
    assert.ok(page.roomTypes.length > 0);
  });

  it("live rooms and prices with tax", async () => {
    const q = await pub("/availability?arrival=2026-10-20&departure=2026-10-22&adults=2");
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.equal(q.body.nights, 2);
    const r = q.body.rooms[0];
    assert.ok(r.totalCents === r.roomCents + r.taxCents && r.roomCents > 0);
    assert.equal(r.rateCode, "BAR");
    assert.equal((await pub("/availability?arrival=2026-09-01&departure=2026-09-02")).status, 400, "no past dates");
  });

  it("books without a card; staff notified; guest emailed; source WEB", async () => {
    const r = (await pub("/availability?arrival=2026-10-20&departure=2026-10-22&adults=2")).body.rooms[0];
    const bad = await pub("/book", { arrival: "2026-10-20", departure: "2026-10-22", roomTypeId: r.roomTypeId, ratePlanId: r.ratePlanId, adults: 2, guest, expectedTotalCents: r.totalCents - 100, acceptPolicies: true });
    assert.equal(bad.status, 409);
    assert.match(bad.body.error, /price changed/);
    const ok = await pub("/book", { arrival: "2026-10-20", departure: "2026-10-22", roomTypeId: r.roomTypeId, ratePlanId: r.ratePlanId, adults: 2, guest, expectedTotalCents: r.totalCents, acceptPolicies: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.cardSaved, false);
    const [res] = (await pg.query(`select source_code, channel, status from reservations where confirmation_number = $1`, [ok.body.confirmationNumber])).rows;
    assert.deepEqual([res.source_code, res.channel, res.status], ["WEB", "direct", "confirmed"]);
    assert.equal((await pg.query(`select count(*)::int n from notifications where title like 'New web booking%'`)).rows[0].n, 1);
    assert.match(sent.at(-1)!.subject, new RegExp(ok.body.confirmationNumber));
    assert.deepEqual(sent.at(-1)!.to, [guest.email]);
  });

  it("card required: online card capture is off; booking still works without a card", async () => {
    await call("PUT", "/api/website", { cardRequired: true }, owner);
    const page = (await pub("")).body;
    // Booking stays open; card capture is unavailable (official Shift4 PMS tokenization not yet certified).
    assert.equal(page.booking.enabled, true);
    assert.equal(page.booking.cardCaptureAvailable, false);
    assert.equal(page.booking.shift4PublicKey, undefined, "no browser card key is exposed");
    const r = (await pub("/availability?arrival=2026-10-25&departure=2026-10-26&adults=1")).body.rooms[0];
    const base = { arrival: "2026-10-25", departure: "2026-10-26", roomTypeId: r.roomTypeId, ratePlanId: r.ratePlanId, adults: 1, guest, expectedTotalCents: r.totalCents, acceptPolicies: true };
    const ok = await pub("/book", base);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.cardSaved, false);
    const [res] = (await pg.query(`select guarantee_type from reservations where confirmation_number = $1`, [ok.body.confirmationNumber])).rows;
    assert.equal(res.guarantee_type, null);
  });

  it("photos: real images only; shown on the page", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    assert.equal((await call("POST", "/api/website/images", { contentType: "image/jpeg", dataBase64: png.toString("base64") }, owner)).status, 400, "type must match the file");
    const up = await call("POST", "/api/website/images", { contentType: "image/png", dataBase64: png.toString("base64"), caption: "Lobby" }, owner);
    assert.equal(up.status, 200, JSON.stringify(up.body));
    await call("PUT", "/api/website", { heroImageId: up.body.id }, owner);
    const page = (await pub("")).body;
    assert.equal(page.gallery[0].caption, "Lobby");
    const img = await call("GET", page.hero);
    assert.equal(img.status, 200);
  });

  it("web address must be unique and valid; public can't change settings", async () => {
    assert.equal((await call("PUT", "/api/website", { slug: "Bad Slug!" }, owner)).status, 400);
    assert.equal((await call("PUT", "/api/website", { published: false })).status, 401);
  });
});
