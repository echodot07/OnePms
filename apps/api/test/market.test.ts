/**
 * Nearby hotels (Google Hotels via SerpApi, faked here): only hotels within
 * the radius and of similar stars count, our own hotel and excluded ones are
 * left out, results are kept 12 hours, refresh is limited, and suggestions
 * start from the local median.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { miles, nearby, median } from "../src/domain/market.js";
import { ADMIN_SECTIONS } from "../src/domain/adminSettings.js";

process.env.SERPAPI_API_KEY = "test-serpapi-key";
const HOME = { lat: 38.7709, lng: -90.3707 }; // Hazelwood, MO
const calls: string[] = [];
/** Google Hotels answer: 3 nearby (5–6 mi), one 40 miles away, one 5-star, and us. */
const fakeFetch = async (url: string) => {
  calls.push(url);
  const p = (name: string, lat: number, lng: number, price: number, stars: number, token = name) => ({ name, property_token: token, gps_coordinates: { latitude: lat, longitude: lng }, rate_per_night: { extracted_lowest: price }, extracted_hotel_class: stars, overall_rating: 4.1, reviews: 300, type: "hotel", link: "https://example.com" });
  return { ok: true, status: 200, json: async () => ({ properties: [
    p("Airport Inn", 38.74, -90.36, 90, 2), p("Budget Stay", 38.79, -90.33, 100, 2), p("Comfort Place", 38.75, -90.42, 120, 3),
    p("Far Away Lodge", 38.63, -91.1, 60, 2), p("Grand Luxury", 38.76, -90.37, 400, 5), p("Our Hotel", 38.7709, -90.3707, 110, 2, "OURS"),
  ] }) };
};
const { call, owner } = await testHotel("2026-10-01", { marketFetch: fakeFetch });
const rules: any = structuredClone(ADMIN_SECTIONS.revenue.defaults);

describe("Nearby hotel prices", () => {
  it("distance math and filters", () => {
    assert.ok(Math.abs(miles(HOME.lat, HOME.lng, 38.63, -91.1) - 40.5) < 2);
    const m = { ...rules.market, ...HOME, ownToken: "OURS", ownStars: 2, starsRange: 1 };
    const hotels = [{ token: "A", name: "A", lat: 38.74, lng: -90.36, priceCents: 9000, hotelClass: 2 }, { token: "F", name: "F", lat: 38.63, lng: -91.1, priceCents: 6000, hotelClass: 2 },
      { token: "L", name: "L", lat: 38.76, lng: -90.37, priceCents: 40000, hotelClass: 5 }, { token: "OURS", name: "Us", lat: HOME.lat, lng: HOME.lng, priceCents: 11000, hotelClass: 2 }] as any;
    assert.deepEqual(nearby(hotels, m).map((h) => h.token), ["A"]);
    assert.equal(median([9000, 10000, 12000]), 10000);
  });

  it("asks for setup first; then shows nearby hotels within 15 miles, without us, the far one and the 5-star", async () => {
    assert.equal((await call("GET", "/api/revenue/market", undefined, owner)).body.setup, true);
    const put = await call("PUT", "/api/admin-settings/revenue", { ...rules, market: { ...rules.market, enabled: true, ...HOME, query: "hotels in Hazelwood, MO", ownToken: "OURS", ownStars: 2, nightsAhead: 3 } }, owner);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const r = await call("GET", "/api/revenue/market", undefined, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.nights.length, 3);
    assert.equal(calls.length, 3, "one search per night");
    assert.match(calls[0]!, /engine=google_hotels/);
    assert.match(calls[0]!, /check_in_date=2026-10-01&check_out_date=2026-10-02/);
    const n = r.body.nights[0];
    assert.deepEqual(n.hotels.map((h: any) => h.name).sort(), ["Airport Inn", "Budget Stay", "Comfort Place"]);
    assert.equal(n.medianCents, 10000);
    assert.ok(n.hotels.every((h: any) => h.distanceMiles <= 15));
    assert.ok(r.body.candidates.some((c: any) => c.token === "OURS"), "all hotels listed to pick yours");
    await call("GET", "/api/revenue/market", undefined, owner);
    assert.equal(calls.length, 3, "kept for 12 hours: no new searches");
  });

  it("refresh searches again, at most every 10 minutes", async () => {
    assert.equal((await call("GET", "/api/revenue/market?refresh=1", undefined, owner)).status, 200);
    assert.equal(calls.length, 6);
    assert.equal((await call("GET", "/api/revenue/market?refresh=1", undefined, owner)).status, 429);
  });

  it("suggestions start from the nearby median (by room type)", async () => {
    const s = (await call("GET", "/api/revenue/suggestions?days=7", undefined, owner)).body;
    const d = s.days[0];
    assert.equal(d.marketMedianCents, 10000);
    assert.equal(d.marketCount, 3);
    const t = d.types.find((x: any) => x.currentCents);
    assert.match(t.reasons.join(" "), /nearby median \$100 \(3 hotels\)/);
  });

  it("excluding a competitor changes the median", async () => {
    const cur: any = (await call("GET", "/api/admin-settings", undefined, owner)).body.revenue.values;
    await call("PUT", "/api/admin-settings/revenue", { ...cur, market: { ...cur.market, excludedTokens: ["Comfort Place"] } }, owner);
    const r = (await call("GET", "/api/revenue/market", undefined, owner)).body;
    assert.equal(r.nights[0].medianCents, 9500);
  });
});
