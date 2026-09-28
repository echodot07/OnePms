/**
 * Settings for each connector: Electronic Keys, Electronic Signatures, ID
 * scanning, Call Accounting and Settlement. Stored in interface_settings,
 * one row per kind. Missing rows fall back to the defaults below.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";

export const INTERFACES = {
  keys: {
    label: "Electronic Keys",
    schema: z.object({
      defaultKeyCount: z.number().int().min(1).max(6),
      promptOnCheckIn: z.boolean(),
      promptOnRoomMove: z.boolean(),
      promptOnExtension: z.boolean(),
      cancelOnCheckOut: z.boolean(),
    }),
    defaults: { defaultKeyCount: 2, promptOnCheckIn: true, promptOnRoomMove: true, promptOnExtension: true, cancelOnCheckOut: true },
  },
  signatures: {
    label: "Electronic Signatures",
    schema: z.object({
      requireRegistrationCard: z.boolean(),
      allowPhoneSigning: z.boolean(),
      phoneLinkMinutes: z.number().int().min(5).max(60),
    }),
    defaults: { requireRegistrationCard: false, allowPhoneSigning: true, phoneLinkMinutes: 15 },
  },
  id_scan: {
    label: "ID Scanning",
    schema: z.object({
      /** Off: IDs can only be typed in by hand. */
      enabled: z.boolean(),
      allowPhone: z.boolean(),
      allowCamera: z.boolean(),
      allowUsb: z.boolean(),
      requireIdAtCheckIn: z.boolean(),
      storeIdImage: z.boolean(),
      /** Delete ID photos after this many days; 0 = never delete. */
      keepImagesDays: z.number().int().min(0).max(3650),
      storeFullIdNumber: z.boolean(),
      /** Guest profile shows ••••1234 until someone allowed presses Reveal. */
      maskIdNumber: z.boolean(),
      /** Phone: after the barcode, also photograph the front (else the back is kept). */
      phoneFrontPhoto: z.boolean(),
      minimumAge: z.number().int().min(0).max(30),
      phoneLinkMinutes: z.number().int().min(5).max(60),
    }),
    defaults: {
      enabled: true, allowPhone: true, allowCamera: true, allowUsb: true, requireIdAtCheckIn: false, storeIdImage: true, keepImagesDays: 90,
      storeFullIdNumber: true, maskIdNumber: true, phoneFrontPhoto: true, minimumAge: 21, phoneLinkMinutes: 15,
    },
  },
  call_accounting: {
    label: "Call Accounting",
    schema: z.object({ postCallsToFolio: z.boolean(), localCallCents: z.number().int().min(0).max(10000), longDistanceMarkupPercent: z.number().min(0).max(500) }),
    defaults: { postCallsToFolio: false, localCallCents: 0, longDistanceMarkupPercent: 0 },
  },
  settlement: {
    label: "Settlement",
    schema: z.object({
      portalUrl: z.union([z.url(), z.literal("")]),
      closeBatchAtNightAudit: z.boolean(),
      toleranceCents: z.number().int().min(0).max(10000),
      /** Staff type their password again to open Settlement. */
      requirePassword: z.boolean().default(true),
      /** …and it locks again after this many minutes without use. */
      unlockMinutes: z.number().int().min(1).max(240).default(15),
    }),
    defaults: { portalUrl: "", closeBatchAtNightAudit: true, toleranceCents: 0, requirePassword: true, unlockMinutes: 15 },
  },
} as const;

export type InterfaceKind = keyof typeof INTERFACES;
export const INTERFACE_KINDS = Object.keys(INTERFACES) as InterfaceKind[];

export async function interfaceConfig<K extends InterfaceKind>(db: Db, propertyId: string, kind: K) {
  const [row] = await db.select().from(s.interfaceSettings).where(and(eq(s.interfaceSettings.propertyId, propertyId), eq(s.interfaceSettings.kind, kind)));
  const def = INTERFACES[kind];
  const stored = { ...((row?.settings as Record<string, unknown>) ?? {}) };
  // Saved before "Store ID image" existed: 0 days meant "don't keep photos".
  if (kind === "id_scan" && !("storeIdImage" in stored) && stored.keepImagesDays === 0) Object.assign(stored, { storeIdImage: false, keepImagesDays: 90 });
  const settings = { ...def.defaults, ...stored } as z.infer<(typeof INTERFACES)[K]["schema"]>;
  return { provider: row?.provider ?? (kind === "signatures" ? "screen" : "none"), mode: row?.mode ?? (kind === "signatures" ? "live" : "off"), settings, hasSecret: !!row?.secretEnc, updatedAt: row?.updatedAt ?? null };
}
