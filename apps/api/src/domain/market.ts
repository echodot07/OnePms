/**
 * Nearby hotels' prices from Google Hotels, through SerpApi
 * (https://serpapi.com/google-hotels-api): engine=google_hotels, q,
 * check_in_date, check_out_date, adults, currency, gl, hl, api_key;
 * results in `properties[]` with name, type, property_token, gps_coordinates,
 * rate_per_night.extracted_lowest, overall_rating, reviews, extracted_hotel_class, link.
 * The API has no radius filter, so hotels are kept when within the radius of
 * the hotel's own location (straight-line miles).
 *
 * Key: SERPAPI_API_KEY on the server (the OnePMS operator's account).
 * Each night searched is one SerpApi search; results are kept 12 hours.
 */
import { and, eq, gte, inArray } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";

export type MarketFetch = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;
export type MarketHotel = { token: string; name: string; lat: number | null; lng: number | null; distanceMiles: number | null; hotelClass: number | null; rating: number | null; reviews: number | null; priceCents: number | null; link: string | null; type: string | null };
type Market = { lat: number | null; lng: number | null; radiusMiles: number; query: string; ownToken: string | null; excludedTokens: string[]; ownStars: number | null; starsRange: number };

const CACHE_MS = 12 * 3600_000;
const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

/** Straight-line distance in miles (haversine). */
export function miles(aLat: number, aLng: number, bLat: number, bLng: number) {
  const r = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(r(bLat - aLat) / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(r(bLng - aLng) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

export const marketKey = () => (process.env.SERPAPI_API_KEY ?? "").trim() || null;

/** One Google Hotels search (up to 2 pages) for one night. */
export async function searchNight(doFetch: MarketFetch, key: string, m: Market, night: string, adults: number): Promise<MarketHotel[]> {
  if (!m.query.trim()) throw new HttpError(400, "Set the search area first (e.g. \"hotels in Hazelwood, MO\").");
  const out: MarketHotel[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < 2; page++) {
    const q = new URLSearchParams({ engine: "google_hotels", q: m.query, check_in_date: night, check_out_date: addDays(night, 1), adults: String(adults), currency: "USD", gl: "us", hl: "en", api_key: key });
    if (pageToken) q.set("next_page_token", pageToken);
    const r = await doFetch(`https://serpapi.com/search.json?${q}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.error) throw new HttpError(502, `Nearby prices couldn't be loaded: ${String(body.error ?? `HTTP ${r.status}`).slice(0, 160)}`);
    for (const p of body.properties ?? []) {
      if (!p?.name) continue;
      const lat = Number(p.gps_coordinates?.latitude), lng = Number(p.gps_coordinates?.longitude);
      const price = Number(p.rate_per_night?.extracted_lowest);
      out.push({
        token: String(p.property_token ?? p.name), name: String(p.name).slice(0, 120),
        lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null, distanceMiles: null,
        hotelClass: Number.isFinite(Number(p.extracted_hotel_class)) ? Number(p.extracted_hotel_class) : null,
        rating: Number.isFinite(Number(p.overall_rating)) ? Number(p.overall_rating) : null, reviews: Number.isFinite(Number(p.reviews)) ? Number(p.reviews) : null,
        priceCents: Number.isFinite(price) && price > 0 ? Math.round(price * 100) : null, link: typeof p.link === "string" ? p.link : null, type: typeof p.type === "string" ? p.type : null,
      });
    }
    pageToken = body.serpapi_pagination?.next_page_token ?? null;
    if (!pageToken) break;
  }
  // Same hotel twice (pages overlap): keep the first.
  const seen = new Set<string>();
  return out.filter((h) => (seen.has(h.token) ? false : (seen.add(h.token), true)));
}

/** Keep hotels within the radius of our location, not us, not excluded, similar stars. */
export function nearby(hotels: MarketHotel[], m: Market) {
  return hotels.map((h) => ({ ...h, distanceMiles: m.lat != null && m.lng != null && h.lat != null && h.lng != null ? Math.round(miles(m.lat, m.lng, h.lat, h.lng) * 10) / 10 : null }))
    .filter((h) => h.token !== m.ownToken && !m.excludedTokens.includes(h.token))
    .filter((h) => m.lat == null || (h.distanceMiles != null && h.distanceMiles <= m.radiusMiles))
    .filter((h) => m.ownStars == null || h.hotelClass == null || Math.abs(h.hotelClass - m.ownStars) <= m.starsRange);
}

export const median = (xs: number[]) => { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y); const i = Math.floor(a.length / 2); return a.length % 2 ? a[i]! : Math.round((a[i - 1]! + a[i]!) / 2); };

/** Nearby hotels for each night: from the 12-hour cache, else searched now. */
export async function marketForNights(db: Db, propertyId: string, nights: string[], m: Market, o: { fetch: MarketFetch; refresh?: boolean; adults?: number }) {
  const adults = o.adults ?? 2;
  const cached = nights.length ? await db.select().from(s.marketRates).where(and(eq(s.marketRates.propertyId, propertyId), inArray(s.marketRates.stayDate, nights), eq(s.marketRates.adults, adults),
    ...(o.refresh ? [] : [gte(s.marketRates.fetchedAt, new Date(Date.now() - CACHE_MS))]))) : [];
  const byNight = new Map<string, { hotels: MarketHotel[]; fetchedAt: Date }>();
  for (const c of cached) if (!o.refresh) byNight.set(c.stayDate, { hotels: c.hotels as MarketHotel[], fetchedAt: c.fetchedAt });
  const missing = nights.filter((n) => !byNight.has(n));
  if (missing.length) {
    const key = marketKey();
    if (!key) throw new HttpError(409, "Nearby prices aren't set up on this server yet (SerpApi key missing). Ask OnePMS support.");
    for (const n of missing) {
      const hotels = await searchNight(o.fetch, key, m, n, adults);
      const now = new Date();
      await db.insert(s.marketRates).values({ propertyId, stayDate: n, adults, hotels, fetchedAt: now })
        .onConflictDoUpdate({ target: [s.marketRates.propertyId, s.marketRates.stayDate, s.marketRates.adults], set: { hotels, fetchedAt: now } });
      byNight.set(n, { hotels, fetchedAt: now });
    }
  }
  return nights.map((n) => {
    const all = byNight.get(n)!;
    const near = nearby(all.hotels, m);
    const prices = near.map((h) => h.priceCents).filter((c): c is number => c != null);
    return { date: n, fetchedAt: all.fetchedAt, all: all.hotels, hotels: near, count: prices.length, medianCents: median(prices), lowCents: prices.length ? Math.min(...prices) : null, highCents: prices.length ? Math.max(...prices) : null };
  });
}

/** Only what's already saved (no new searches): for suggestions on page load. */
export async function cachedMarket(db: Db, propertyId: string, nights: string[], m: Market, adults = 2) {
  const out = new Map<string, { medianCents: number | null; count: number }>();
  if (!nights.length) return out;
  const rows = await db.select().from(s.marketRates).where(and(eq(s.marketRates.propertyId, propertyId), inArray(s.marketRates.stayDate, nights), eq(s.marketRates.adults, adults)));
  for (const r of rows) {
    const prices = nearby(r.hotels as MarketHotel[], m).map((h) => h.priceCents).filter((c): c is number => c != null);
    out.set(r.stayDate, { medianCents: median(prices), count: prices.length });
  }
  return out;
}
