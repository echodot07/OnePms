/**
 * Administration options kept on the property (properties.settings.admin),
 * one section per screen. Each section says where OnePMS uses it, so the
 * owner can see which switches change behaviour today.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";

const Brand = z.enum(["VISA", "MC", "AMEX", "DISC"]);

export const ADMIN_SECTIONS = {
  defaults: {
    label: "Default settings",
    usedBy: "Pre-fills new reservations and walk-ins.",
    schema: z.object({
      sourceCode: z.string().max(20), walkInSourceCode: z.string().max(20), marketCode: z.string().max(20),
      guaranteeType: z.string().max(20), paymentType: z.string().max(20), adults: z.number().int().min(1).max(12),
    }),
    defaults: { sourceCode: "PHONE", walkInSourceCode: "WALKIN", marketCode: "", guaranteeType: "CC", paymentType: "", adults: 1 },
  },
  revenue: {
    label: "Revenue management",
    usedBy: "Price suggestions on the Revenue page. Nothing changes until someone accepts a suggestion.",
    schema: z.object({
      /** Rate code the suggestions are for (its standard price is the starting point). */
      rateCode: z.string().max(20),
      /** Hotel occupancy on the books → change from the standard price. Highest matching band wins. */
      bands: z.array(z.object({ minOccupancy: z.number().int().min(0).max(100), adjustPercent: z.number().int().min(-50).max(200) })).min(1).max(12),
      /** Nights with this many new bookings in the last 7 days get an extra increase. */
      paceBookings: z.number().int().min(1).max(100), pacePercent: z.number().int().min(0).max(100),
      /** Within this many days of arrival and under this occupancy: an extra discount. */
      lastMinuteDays: z.number().int().min(0).max(30), lastMinuteBelowOccupancy: z.number().int().min(0).max(100), lastMinutePercent: z.number().int().min(0).max(50),
      /** Never suggest below / above these (per room type, cents). */
      floors: z.record(z.string(), z.number().int().min(0).max(10_000_00)), ceilings: z.record(z.string(), z.number().int().min(0).max(10_000_00)),
      /** "whole" = $129, "99" = $128.99, "none" = exact cents. */
      rounding: z.enum(["whole", "99", "none"]),
      /** Only show suggestions that differ from the current price by at least this much. */
      minChangePercent: z.number().int().min(0).max(50),
      /** Nearby hotels (Google Hotels): compare, and start suggestions from the local market price. */
      market: z.object({
        enabled: z.boolean(),
        /** The hotel's own location; nearby = within radiusMiles of it. */
        lat: z.number().min(-90).max(90).nullable(), lng: z.number().min(-180).max(180).nullable(),
        radiusMiles: z.number().int().min(1).max(50),
        /** Search words, e.g. "hotels in Hazelwood, MO". */
        query: z.string().trim().max(120),
        /** Google's id for this hotel (left out of the comparison). */
        ownToken: z.string().max(200).nullable(),
        /** Hotels the owner doesn't compete with. */
        excludedTokens: z.array(z.string().max(200)).max(200),
        /** Compare only with hotels within this many stars of ours (null = all). */
        ownStars: z.number().int().min(1).max(5).nullable(), starsRange: z.number().int().min(0).max(4),
        /** Price vs. the nearby median: −10 = 10% below, 0 = at, +5 = 5% above. */
        positionPercent: z.number().int().min(-50).max(50),
        /** How far to weigh the market vs. our own standard price (0–100). */
        weightPercent: z.number().int().min(0).max(100),
        nightsAhead: z.number().int().min(1).max(30),
      }),
    }),
    defaults: {
      rateCode: "BAR",
      bands: [{ minOccupancy: 0, adjustPercent: -10 }, { minOccupancy: 30, adjustPercent: -5 }, { minOccupancy: 50, adjustPercent: 0 }, { minOccupancy: 70, adjustPercent: 10 }, { minOccupancy: 85, adjustPercent: 20 }, { minOccupancy: 95, adjustPercent: 30 }],
      paceBookings: 3, pacePercent: 5, lastMinuteDays: 2, lastMinuteBelowOccupancy: 50, lastMinutePercent: 10,
      floors: {} as Record<string, number>, ceilings: {} as Record<string, number>, rounding: "whole" as "whole" | "99" | "none", minChangePercent: 3,
      market: { enabled: false, lat: null as number | null, lng: null as number | null, radiusMiles: 15, query: "", ownToken: null as string | null, excludedTokens: [] as string[],
        ownStars: null as number | null, starsRange: 1, positionPercent: 0, weightPercent: 70, nightsAhead: 14 },
    },
  },
  creditCard: {
    label: "Credit card settings",
    usedBy: "Card sales, holds and deposits refuse brands that aren't accepted. Card numbers and CVV are never stored.",
    schema: z.object({ acceptedBrands: z.array(Brand).min(1) }),
    defaults: { acceptedBrands: ["VISA", "MC", "AMEX", "DISC"] as ("VISA" | "MC" | "AMEX" | "DISC")[] },
  },
  shiftClose: {
    label: "Shift close settings",
    usedBy: "Closing a cash drawer. A difference within the tolerance can be closed by the clerk (with a note); bigger ones need a manager. \"Open a drawer\" makes staff who take cash open their drawer before using OnePMS: after night audit (a new business day), or always.",
    schema: z.object({ toleranceCents: z.number().int().min(0).max(100_00), requireNoteForAnyDifference: z.boolean(), requireOpenDrawer: z.enum(["off", "after_audit", "always"]).optional() }),
    defaults: { toleranceCents: 0, requireNoteForAnyDifference: true, requireOpenDrawer: "after_audit" as "off" | "after_audit" | "always" },
  },
  reportEmail: {
    label: "Reports in the night audit email",
    usedBy: "After Close day, the email carries the reports ticked here (as PDF and/or CSV in the classic layout). \"summary\" is the managers report, forecast and department recap in the email itself.",
    schema: z.object({ reports: z.array(z.string().max(40)).min(1).max(30), attachPdf: z.boolean(), attachCsv: z.boolean() }),
    defaults: { reports: ["summary"] as string[], attachPdf: false, attachCsv: true },
  },
  checkIn: {
    label: "Payment before check-in",
    usedBy: "Check-in (and Save & Check In for walk-ins) is refused until at least this share of the first stay period is paid: arrival to the next payment due date, or the whole stay. Set 0 to switch the rule off.",
    schema: z.object({ minPaymentPercent: z.number().int().min(0).max(100) }),
    defaults: { minPaymentPercent: 50 },
  },
  taxes: {
    label: "Auto-adjust taxes",
    usedBy: "Adjusting a room night on a folio also takes off the matching share of its taxes.",
    schema: z.object({ autoAdjustTaxes: z.boolean() }),
    defaults: { autoAdjustTaxes: true },
  },
  fiscal: {
    label: "Fiscal calendar",
    usedBy: "Year-to-date columns in the Managers Report start at the fiscal year's first month.",
    schema: z.object({ yearStartMonth: z.number().int().min(1).max(12) }),
    defaults: { yearStartMonth: 1 },
  },
  exchangeRates: {
    label: "Exchange rates",
    usedBy: "Reference only. OnePMS bills and settles in US dollars; rates here are not applied to any charge.",
    schema: z.object({ rates: z.array(z.object({ currency: z.string().regex(/^[A-Z]{3}$/), perUsd: z.number().positive().max(100000), effectiveFrom: z.iso.date() })).max(50) }),
    defaults: { rates: [] as { currency: string; perUsd: number; effectiveFrom: string }[] },
  },
} as const;

export type AdminSection = keyof typeof ADMIN_SECTIONS;
export const ADMIN_SECTION_KEYS = Object.keys(ADMIN_SECTIONS) as AdminSection[];
type Values<K extends AdminSection> = z.infer<(typeof ADMIN_SECTIONS)[K]["schema"]>;

export function adminFromProperty<K extends AdminSection>(p: { settings: unknown }, k: K): Values<K> {
  const saved = ((p.settings as any)?.admin?.[k] ?? {}) as object;
  return { ...ADMIN_SECTIONS[k].defaults, ...saved } as Values<K>;
}

export async function adminSetting<K extends AdminSection>(db: Db, propertyId: string, k: K): Promise<Values<K>> {
  const [p] = await db.select({ settings: s.properties.settings }).from(s.properties).where(eq(s.properties.id, propertyId));
  return adminFromProperty(p!, k);
}

/** First day of the fiscal year that contains `date`. */
export function fiscalYearStart(date: string, startMonth: number) {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  return `${m >= startMonth ? y : y - 1}-${String(startMonth).padStart(2, "0")}-01`;
}
