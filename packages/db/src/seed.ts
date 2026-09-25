/**
 * Starting data for Welcome Suites Hazelwood. Everything here is only a
 * starting point: the owner can change all of it in Settings after launch.
 */
import { eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema/index.js";

type AnyDb = PgDatabase<PgQueryResultHKT, typeof s>;

export const PERMISSIONS: [code: string, description: string, requiresApproval?: boolean][] = [
  ["dashboard.view", "View dashboard and KPIs"],
  ["reservation.view", "View reservations"],
  ["reservation.create", "Create reservations and walk-ins"],
  ["reservation.modify", "Modify reservations"],
  ["reservation.cancel", "Cancel reservations"],
  ["reservation.checkin", "Check guests in"],
  ["reservation.checkout", "Check guests out"],
  ["reservation.move", "Move guests between rooms"],
  ["reservation.no_show", "Mark no-shows"],
  ["guest.view", "View guest profiles"],
  ["guest.edit", "Edit guest profiles"],
  ["guest.do_not_rent", "Flag guests as do-not-rent", true],
  ["folio.view", "View folios"],
  ["folio.post", "Post charges"],
  ["folio.adjust", "Post adjustments and reversals", true],
  ["folio.refund", "Issue refunds", true],
  ["payment.take", "Take payments"],
  ["payment.void", "Void payments", true],
  ["rate.view", "View rates"],
  ["rate.edit", "Edit rates, inventory and restrictions"],
  ["rate.override", "Override a quoted rate", true],
  ["discount.large", "Give discounts above the allowed limit", true],
  ["cash.shift", "Open and close cash drawers"],
  ["cash.variance", "Accept a cash drawer difference", true],
  ["housekeeping.view", "View housekeeping board"],
  ["housekeeping.update", "Update room cleaning status"],
  ["housekeeping.inspect", "Inspect rooms"],
  ["maintenance.view", "View work orders"],
  ["maintenance.update", "Create and update work orders"],
  ["room.block", "Put rooms out of order"],
  ["night_audit.run", "Run night audit"],
  ["report.view", "View reports"],
  ["report.financial", "View financial reports"],
  ["channel.view", "View Channel Manager"],
  ["channel.publish", "Publish rates and availability to SHR"],
  ["channel.mapping", "Edit SHR room/rate mappings"],
  ["settings.property", "Edit hotel settings (deposit, overbooking, times)"],
  ["settings.rooms", "Edit rooms and room types"],
  ["settings.tax", "Edit tax rules", true],
  ["settings.users", "Manage staff accounts and roles"],
  ["audit_log.view", "View the change history"],
];

const ALL = PERMISSIONS.map(([c]) => c);
const pick = (...prefixes: string[]) =>
  ALL.filter((c) => prefixes.some((p) => c === p || c.startsWith(p + ".")));

export const ROLES: Record<string, string[]> = {
  Owner: ALL,
  Manager: ALL.filter((c) => c !== "settings.users"),
  "Front Desk": [
    "dashboard.view",
    ...pick("reservation"),
    "guest.view",
    "guest.edit",
    "folio.view",
    "folio.post",
    "payment.take",
    "rate.view",
    "cash.shift",
    "housekeeping.view",
    "maintenance.view",
    "maintenance.update",
  ],
  Housekeeping: pick("housekeeping").concat("maintenance.view", "maintenance.update"),
  Maintenance: pick("maintenance").concat("housekeeping.view", "room.block"),
  "Night Auditor": [
    "dashboard.view",
    ...pick("reservation"),
    "guest.view",
    "folio.view",
    "folio.post",
    "payment.take",
    "rate.view",
    "cash.shift",
    "night_audit.run",
    "report.view",
    "report.financial",
  ],
};

/** Starting BAR from the prototype's Channel Manager. Owner edits in Settings → Room types. */
export const ROOM_TYPES = [
  { code: "QBSK", name: "Queen Bed Suite with Kitchen", isAccessible: false, sortOrder: 1, defaultRateCents: 7500 },
  { code: "QBSKA", name: "Queen Kitchen Accessible", isAccessible: true, sortOrder: 2, defaultRateCents: 7500 },
  { code: "DQBSK", name: "Deluxe Queen Kitchen + Sofa", isAccessible: false, sortOrder: 3, defaultRateCents: 8000 },
  { code: "PQSK", name: "Premium Queen Kitchen", isAccessible: false, sortOrder: 4, defaultRateCents: 9000 },
];

/**
 * From Jonas Chorum tax setup (screenshot 2026-09-25). Total 22.238%.
 * Long stay: nights 1–30 taxed, night 31+ tax-free, no refund of nights
 * 1–30 (owner, 2026-09-25).
 */
export const TAX_RULES = [
  { code: "24000", name: "State Lodging Tax", ratePercent: "9.9880", effectiveFrom: "2021-06-01", effectiveTo: "2100-12-31" },
  { code: "24500", name: "City Accommodations Tax", ratePercent: "5.0000", effectiveFrom: "2021-06-01", effectiveTo: "2100-12-31" },
  { code: "24600", name: "3.75% Convention & Tourism Tax", ratePercent: "3.7500", effectiveFrom: "2021-06-24", effectiveTo: "2100-12-31" },
  { code: "24510", name: "3.5% Convention & Sports Tax", ratePercent: "3.5000", effectiveFrom: "2024-02-20", effectiveTo: "2100-02-20" },
].map((t) => ({ ...t, exemptAfterNights: 30 }));

/**
 * Room list from Jonas (owner, 2026-09-25): 72 rooms. 216 was missing from
 * the list but exists; typed QBSK like 205–220 until the owner says otherwise.
 */
export const ROOMS: Record<string, string[]> = {
  DQBSK: [...range(101, 104), ...range(201, 204), ...range(221, 224), ...range(301, 304), ...range(322, 325)],
  QBSK: [...range(105, 119), ...range(205, 220), ...range(305, 313), ...range(315, 321)],
  QBSKA: range(120, 123),
  PQSK: ["314"],
};

function range(a: number, b: number) {
  return Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
}

export async function seed(db: AnyDb) {
  const existing = await db.select().from(s.properties).where(eq(s.properties.code, "WELHAZ"));
  if (existing.length) return { skipped: true as const };

  return db.transaction(async (tx) => {
    const [org] = await tx.insert(s.organizations).values({ name: "Welcome Suites" }).returning();
    const [prop] = await tx
      .insert(s.properties)
      .values({
        organizationId: org!.id,
        code: "WELHAZ",
        name: "Welcome Suites Hazelwood",
        timezone: "America/Chicago",
        shrChainCode: "MSICI",
        city: "Hazelwood",
        region: "MO",
        overbookingEnabled: false,
        securityDepositCents: 10000,
        depositReturnPolicy: "after_checkout",
      })
      .returning();
    const propertyId = prop!.id;

    await tx
      .insert(s.permissions)
      .values(PERMISSIONS.map(([code, description, requiresApproval]) => ({ code, description, requiresApproval: !!requiresApproval })))
      .onConflictDoNothing();

    for (const [name, codes] of Object.entries(ROLES)) {
      const [role] = await tx.insert(s.roles).values({ organizationId: org!.id, name }).returning();
      await tx.insert(s.rolePermissions).values(codes.map((permissionCode) => ({ roleId: role!.id, permissionCode })));
    }

    const types = await tx
      .insert(s.roomTypes)
      .values(ROOM_TYPES.map((t) => ({ ...t, propertyId })))
      .returning();
    const typeId = new Map(types.map((t) => [t.code, t.id]));

    await tx.insert(s.rooms).values(
      Object.entries(ROOMS).flatMap(([code, numbers]) =>
        numbers.map((number) => ({
          propertyId,
          roomTypeId: typeId.get(code)!,
          number,
          floor: Math.floor(Number(number) / 100),
        })),
      ),
    );

    await tx.insert(s.taxRules).values(
      TAX_RULES.map((t, i) => ({ ...t, propertyId, appliesTo: "room", postingMode: "per_posting", sortOrder: i + 1 })),
    );

    await tx.insert(s.ratePlans).values({ propertyId, code: "BAR", name: "Best Available Rate" });

    return { skipped: false as const, propertyId };
  });
}
