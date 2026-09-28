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
  creditCard: {
    label: "Credit card settings",
    usedBy: "Card sales, holds and deposits refuse brands that aren't accepted. Card numbers and CVV are never stored.",
    schema: z.object({ acceptedBrands: z.array(Brand).min(1) }),
    defaults: { acceptedBrands: ["VISA", "MC", "AMEX", "DISC"] as ("VISA" | "MC" | "AMEX" | "DISC")[] },
  },
  shiftClose: {
    label: "Shift close settings",
    usedBy: "Closing a cash drawer. A difference within the tolerance can be closed by the clerk (with a note); bigger ones need a manager.",
    schema: z.object({ toleranceCents: z.number().int().min(0).max(100_00), requireNoteForAnyDifference: z.boolean() }),
    defaults: { toleranceCents: 0, requireNoteForAnyDifference: true },
  },
  reportEmail: {
    label: "Reports in the night audit email",
    usedBy: "After Close day, the email carries the reports ticked here (as PDF and/or CSV in the Jonas layout). \"summary\" is the managers report, forecast and department recap in the email itself.",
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
