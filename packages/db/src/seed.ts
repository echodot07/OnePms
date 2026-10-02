/**
 * Starting data for Welcome Suites Hazelwood. Everything here is only a
 * starting point: the owner can change all of it in Settings after launch.
 */
import { and, eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as s from "./schema/index.js";
import { DEFAULT_TEMPLATES } from "./templates.js";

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
  ["task.view", "View the Task Center"],
  ["task.manage", "Create, assign and edit tasks"],
  ["automation.manage", "Set up automations (when X happens, do Y)"],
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
  ["data.import", "Import data from a previous PMS", true],
  ["guest.id_scan", "Scan guest IDs and approve the details"],
  ["guest.id_view", "See ID images and full ID numbers"],
  ["key.issue", "Make, update and cancel room keys"],
  ["document.sign", "Collect guest signatures"],
  ["document.templates", "Edit registration card, agreement, folio and receipt templates"],
  ["settings.devices", "Set up stations, devices and interfaces"],
  ["settlement.view", "View card settlement, batches and reconciliation"],
  ["settlement.batch", "Close card batches", true],
  ["settlement.reconcile", "Record processor and bank totals for batches", true],
  ["integration.view", "View SHR interface status, activity and mapping errors"],
  ["integration.retry", "Retry or ignore failed SHR messages"],
  ["integration.logs", "See SHR message XML and test details (secrets masked)"],
  ["integration.config", "Set up the SHR interface: environment, mappings, mock tests", true],
  ["integration.credentials", "Enter or replace SHR passwords", true],
  ["shift4.view", "View Shift4 status, payments, activity and errors"],
  ["shift4.reconcile", "Check unknown card payments with Shift4; void partial approvals"],
  ["shift4.logs", "See sanitized Shift4 requests and responses"],
  ["shift4.config", "Set up Shift4: environment, Auth Token, devices, tests and certification", true],
];

/** Integration settings, raw XML and passwords are Owner-only unless the owner gives them to a role. */
const OWNER_ONLY = ["settings.users", "data.import", "integration.logs", "integration.config", "integration.credentials", "shift4.logs", "shift4.config"];

const ALL = PERMISSIONS.map(([c]) => c);
const pick = (...prefixes: string[]) =>
  ALL.filter((c) => prefixes.some((p) => c === p || c.startsWith(p + ".")));

export const ROLES: Record<string, string[]> = {
  Owner: ALL,
  Manager: ALL.filter((c) => !OWNER_ONLY.includes(c)),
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
    "guest.id_scan",
    "key.issue",
    "document.sign",
    ...pick("task"),
  ],
  Housekeeping: pick("housekeeping").concat("maintenance.view", "maintenance.update", "task.view", "task.manage"),
  Maintenance: pick("maintenance").concat("housekeeping.view", "room.block", "task.view", "task.manage"),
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
    "guest.id_scan",
    "key.issue",
    "document.sign",
    "settlement.view",
    "settlement.batch",
    "task.view",
    "task.manage",
  ],
};

export const ROOM_TYPES = [
  { code: "QBSK", name: "Queen Bed Suite with Kitchen", isAccessible: false, sortOrder: 1 },
  { code: "QBSKA", name: "Queen Kitchen Accessible", isAccessible: true, sortOrder: 2 },
  { code: "DQBSK", name: "Deluxe Queen Kitchen + Sofa", isAccessible: false, sortOrder: 3 },
  { code: "PQSK", name: "Premium Queen Kitchen", isAccessible: false, sortOrder: 4 },
];

/**
 * Length-of-stay rate codes (owner, 2026-09-25): 1–6 nights nightly,
 * 7–29 weekly, 30+ monthly. BAR prices from the prototype's Channel
 * Manager; weekly/monthly prices are left for the owner to enter.
 */
export const RATE_PLANS = [
  { code: "BAR", name: "Nightly Rack Rate", minNights: 1, maxNights: 6, priceUnit: "night", sortOrder: 1,
    prices: { QBSK: 7500, QBSKA: 7500, DQBSK: 8000, PQSK: 9000 } as Record<string, number> },
  { code: "WEEKLY", name: "Weekly Rate", minNights: 7, maxNights: 29, priceUnit: "week", sortOrder: 2, prices: {} as Record<string, number> },
  { code: "MONTHLY", name: "Monthly Rate", minNights: 30, maxNights: null, priceUnit: "month", sortOrder: 3, prices: {} as Record<string, number> },
];

/** Starting pick-lists. The owner can rename, add or hide entries in Settings → Lists. */
export const LOOKUPS: Record<string, [code: string, label: string][]> = {
  source: [["PHONE", "Phone"], ["WALKIN", "Walk-in"], ["EMAIL", "Email"], ["WEB", "Hotel website"], ["SHR", "SHR / brand site"], ["EXPEDIA", "Expedia"], ["BOOKING", "Booking.com"], ["REPEAT", "Repeat guest"], ["OTHER", "Other"]],
  market: [["CorpBus", "Corporate business"], ["Leisure", "Leisure"], ["ExtStay", "Extended stay"], ["Govt", "Government"], ["Insur", "Insurance / relocation"], ["Group", "Group"], ["Other", "Other"]],
  vip: [["VIP", "VIP"], ["FREQ", "Frequent guest"], ["STAFF", "Staff / friends & family"]],
  hold_type: [["CC", "Credit card"], ["DEP", "Cash deposit"], ["DB", "Direct bill"], ["NONE", "No guarantee"]],
  payment_type: [["VISA", "Visa"], ["MC", "Mastercard"], ["AMEX", "American Express"], ["DISC", "Discover"], ["CASH", "Cash"], ["CHECK", "Check"], ["DB", "Direct bill"]],
  phone_type: [["MOBILE", "Mobile"], ["HOME", "Home"], ["WORK", "Work"]],
  opt_out_reason: [["REQUEST", "Guest request"], ["BOUNCED", "Email bounced"], ["OTHER", "Other"]],
  id_type: [["DL", "Driver's license"], ["STATEID", "State ID"], ["PASSPORT", "Passport"], ["MILITARY", "Military ID"]],
  cancel_reason: [["PLANS", "Change of plans"], ["PRICE", "Found a better price"], ["DUP", "Duplicate booking"], ["HOTEL", "Hotel cancelled"], ["NOSHOWCC", "Card declined"], ["OTHER", "Other"]],
  denial_reason: [["SOLDOUT", "Sold out"], ["PRICE", "Rate too high"], ["ROOMTYPE", "Room type not available"], ["LOS", "Length of stay restriction"], ["PETS", "Pet policy"], ["OTHER", "Other"]],
  group_booking_method: [["ROOMING", "Rooming list"], ["CALLIN", "Guests call in"], ["LINK", "Booking link"]],
  ooo_reason: [["MAINT", "Maintenance"], ["RENO", "Renovation"], ["PEST", "Pest treatment"], ["SMOKE", "Smoke treatment"], ["OWNER", "Owner hold"], ["OTHER", "Other"]],
  common_area: [["LOBBY", "Lobby"], ["LAUNDRY", "Guest laundry"], ["FITNESS", "Fitness room"], ["HALLS", "Hallways"], ["PARKING", "Parking lot"], ["POOL", "Pool"]],
  guarantee_policy: [["CC", "Guaranteed by credit card"], ["DEP", "Deposit required"], ["DB", "Direct bill approved"], ["6PM", "6 PM hold (not guaranteed)"]],
  cancel_policy: [["24H", "Cancel 24 hours before arrival"], ["48H", "Cancel 48 hours before arrival"], ["NONREF", "Non-refundable"], ["30D", "Monthly stays: 30 days notice"]],
  waitlist_priority: [["HIGH", "High"], ["NORMAL", "Normal"], ["LOW", "Low"]],
  estimated_arrival: [["AM", "Before 12 PM"], ["EARLYPM", "12 PM – 3 PM"], ["PM", "3 PM – 6 PM"], ["EVE", "6 PM – 10 PM"], ["LATE", "After 10 PM"]],
  tax_exempt_reason: [["GOV", "Government"], ["LONG", "Long stay (31+ nights)"], ["NONPROFIT", "Non-profit"], ["DIPLO", "Diplomatic"], ["OTHER", "Other (manager)"]],
  accounting_group: [["ROOM", "Room revenue"], ["TAX", "Taxes"], ["FEES", "Fees & other revenue"], ["PAY", "Payments"], ["DEP", "Deposits"]],
  hk_zone: [["F1", "Floor 1"], ["F2", "Floor 2"], ["F3", "Floor 3"]],
  hk_plan: [["STAY7", "Stayover clean every 7 nights"], ["TOWEL", "Towel & trash every 3 nights"], ["DEEP", "Deep clean at checkout"]],
  room_class: [["SUITE", "Studio suite"], ["ADA", "Accessible"], ["PREM", "Premium"]],
  room_feature: [["KITCHEN", "Full kitchen"], ["SOFA", "Sofa bed"], ["ROLLIN", "Roll-in shower"], ["NOSMOKE", "Non-smoking"], ["PETOK", "Pet friendly"], ["VIEW", "Good view"]],
  arc_partner: [],
  loyalty_program: [],
};

/** Starting chart of accounts. Codes can be matched to the owner's accounting system later. */
export const GL_ACCOUNTS: [code: string, name: string, type: string][] = [
  ["1010", "Cash on hand", "asset"], ["1020", "Card clearing (Shift4)", "asset"], ["1030", "Checks to deposit", "asset"],
  ["1200", "Guest ledger", "asset"], ["2100", "Lodging taxes payable", "liability"], ["2200", "Security deposits held", "liability"],
  ["4000", "Room revenue", "revenue"], ["4100", "Other revenue (fees)", "revenue"],
  ["3900", "Conversion clearing (previous PMS opening balances)", "equity"],
];

/**
 * Folio transaction codes. For every code a positive folio amount debits
 * the guest ledger (1200) and credits the other account; negative amounts
 * (payments, reversals) do the opposite.
 */
export const TRANSACTION_CODES: { code: string; name: string; credit: string; category: string; userPostable?: boolean; defaultAmountCents?: number }[] = [
  { code: "RM", name: "Room charge", credit: "4000", category: "room" },
  { code: "PET", name: "Pet fee", credit: "4100", category: "fee", userPostable: true },
  { code: "LATE", name: "Late checkout", credit: "4100", category: "fee", userPostable: true },
  { code: "DMG", name: "Damage", credit: "4100", category: "fee", userPostable: true },
  { code: "SMOKE", name: "Smoking fee", credit: "4100", category: "fee", userPostable: true },
  { code: "LAUNDRY", name: "Laundry", credit: "4100", category: "fee", userPostable: true },
  { code: "MISC", name: "Miscellaneous", credit: "4100", category: "fee", userPostable: true },
  { code: "PMT-CASH", name: "Cash payment", credit: "1010", category: "payment" },
  { code: "PMT-CARD", name: "Card payment", credit: "1020", category: "payment" },
  { code: "PMT-CHECK", name: "Check payment", credit: "1030", category: "payment" },
  { code: "DEP-APPLY", name: "Deposit applied", credit: "2200", category: "deposit" },
  { code: "OPEN-BAL", name: "Opening balance from previous PMS", credit: "3900", category: "conversion" },
  // Moves what a guest owes to another folio: guest ledger on both sides, so it nets to zero.
  { code: "XFER", name: "Folio transfer", credit: "1200", category: "transfer" },
];

export const LOOKUP_LISTS: Record<string, string> = {
  source: "Reservation sources", market: "Markets", vip: "VIP codes", hold_type: "Hold types",
  payment_type: "Payment types", phone_type: "Phone types", opt_out_reason: "Email opt-out reasons", id_type: "ID types",
  cancel_reason: "Cancellation reasons", denial_reason: "Denial (turn-away) reasons", group_booking_method: "Group booking methods",
  ooo_reason: "Maintenance / out-of-order reasons", common_area: "Common areas", guarantee_policy: "Guarantee policies",
  cancel_policy: "Cancellation policies", waitlist_priority: "Wait-list priorities", estimated_arrival: "Estimated arrival times",
  tax_exempt_reason: "Tax-exempt reasons", accounting_group: "Accounting groups", hk_zone: "Housekeeping zones", hk_plan: "Housekeeping plans",
  room_class: "Room classes", room_feature: "Room features", arc_partner: "ARC / IATA travel agency partners", loyalty_program: "Loyalty programs",
};

export const STATIONS: [code: string, name: string, location: string][] = [
  ["FD1", "Front Desk 1", "Lobby, left"],
  ["FD2", "Front Desk 2", "Lobby, right"],
  ["BO", "Back Office", "Manager's office"],
];

/**
 * From the hotel's previous PMS tax setup (screenshot 2026-09-25). Total 22.238%.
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
 * Room list from the previous PMS (owner, 2026-09-25): 72 rooms. 216 was missing from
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
  if (existing.length) {
    await ensureDefaults(db, existing[0]!.id);
    return { skipped: true as const };
  }
  const result = await createHotel(db);
  await ensureDefaults(db, result.propertyId);
  return result;
}

/**
 * Adds starting rate codes and pick-lists that don't exist yet. Never
 * changes anything the owner already set up.
 */
export async function ensureDefaults(db: AnyDb, propertyId: string) {
  await db.transaction(async (tx) => {
    // New permissions added in later versions; the Owner role always gets them all.
    const known = new Set((await tx.select({ code: s.permissions.code }).from(s.permissions)).map((p) => p.code));
    await tx.insert(s.permissions).values(PERMISSIONS.map(([code, description, requiresApproval]) => ({ code, description, requiresApproval: !!requiresApproval }))).onConflictDoNothing();
    const [prop] = await tx.select({ org: s.properties.organizationId }).from(s.properties).where(eq(s.properties.id, propertyId));
    const [owner] = await tx.select().from(s.roles).where(and(eq(s.roles.organizationId, prop!.org), eq(s.roles.name, "Owner")));
    if (owner) await tx.insert(s.rolePermissions).values(PERMISSIONS.map(([code]) => ({ roleId: owner.id, permissionCode: code }))).onConflictDoNothing();
    // A brand-new permission also goes to the standard roles that include it by default
    // (only the first time it appears, so the owner's later changes are kept).
    if (known.size) {
      const fresh = PERMISSIONS.map(([c]) => c).filter((c) => !known.has(c));
      for (const role of await tx.select().from(s.roles).where(eq(s.roles.organizationId, prop!.org))) {
        const give = fresh.filter((c) => ROLES[role.name]?.includes(c));
        if (give.length && role.name !== "Owner") await tx.insert(s.rolePermissions).values(give.map((permissionCode) => ({ roleId: role.id, permissionCode }))).onConflictDoNothing();
      }
    }

    const stations = await tx.select({ id: s.stations.id }).from(s.stations).where(eq(s.stations.propertyId, propertyId));
    if (!stations.length) await tx.insert(s.stations).values(STATIONS.map(([code, name, location]) => ({ propertyId, code, name, location })));

    const templates = await tx.select({ kind: s.documentTemplates.kind }).from(s.documentTemplates).where(eq(s.documentTemplates.propertyId, propertyId));
    for (const t of DEFAULT_TEMPLATES.filter((d) => !templates.some((x) => x.kind === d.kind))) {
      const [row] = await tx.insert(s.documentTemplates).values({ propertyId, kind: t.kind, name: t.name }).returning();
      await tx.insert(s.documentTemplateVersions).values({ templateId: row!.id, version: 1, content: t.content, note: "Starting template" });
    }

    const plans = await tx.select().from(s.ratePlans).where(eq(s.ratePlans.propertyId, propertyId));
    const types = await tx.select().from(s.roomTypes).where(eq(s.roomTypes.propertyId, propertyId));
    const hasTiers = plans.some((p) => p.autoSelect);
    for (const def of RATE_PLANS) {
      let plan = plans.find((p) => p.code === def.code);
      const tier = { name: def.name, minNights: def.minNights, maxNights: def.maxNights, priceUnit: def.priceUnit, sortOrder: def.sortOrder, autoSelect: true };
      if (!plan) {
        [plan] = await tx.insert(s.ratePlans).values({ propertyId, code: def.code, ...tier }).returning();
        const prices = types.filter((t) => def.prices[t.code] != null).map((t) => ({ ratePlanId: plan!.id, roomTypeId: t.id, nightlyCents: def.prices[t.code]! }));
        if (prices.length) await tx.insert(s.ratePlanPrices).values(prices).onConflictDoNothing();
      } else if (!hasTiers) {
        // First time length-of-stay tiers are introduced: turn the existing BAR into the nightly tier.
        await tx.update(s.ratePlans).set(tier).where(eq(s.ratePlans.id, plan.id));
      }
    }

    const lookups = await tx.select({ list: s.lookupValues.list }).from(s.lookupValues).where(eq(s.lookupValues.propertyId, propertyId));
    const have = new Set(lookups.map((l) => l.list));
    const rows = Object.entries(LOOKUPS).filter(([list]) => !have.has(list))
      .flatMap(([list, values]) => values.map(([code, label], i) => ({ propertyId, list, code, label, sortOrder: i + 1 })));
    if (rows.length) await tx.insert(s.lookupValues).values(rows);

    // Accounts and transaction codes (one tax code per tax rule).
    await tx.insert(s.glAccounts).values(GL_ACCOUNTS.map(([code, name, type]) => ({ propertyId, code, name, type }))).onConflictDoNothing();
    const accounts = new Map((await tx.select().from(s.glAccounts).where(eq(s.glAccounts.propertyId, propertyId))).map((a) => [a.code, a.id]));
    const taxCodes = [...new Map((await tx.select().from(s.taxRules).where(eq(s.taxRules.propertyId, propertyId))).map((t) => [t.code, t.name])).entries()];
    const codes: (typeof TRANSACTION_CODES)[number][] = [
      ...TRANSACTION_CODES,
      ...taxCodes.map(([code, name]) => ({ code: `TAX-${code}`, name, credit: "2100", category: "tax" })),
    ];
    await tx.insert(s.transactionCodes).values(codes.map((c) => ({
      propertyId, code: c.code, name: c.name, category: c.category, userPostable: !!c.userPostable,
      defaultAmountCents: c.defaultAmountCents ?? null, debitAccountId: accounts.get("1200")!, creditAccountId: accounts.get(c.credit)!,
    }))).onConflictDoNothing();
  });
}

async function createHotel(db: AnyDb) {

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

    return { skipped: false as const, propertyId };
  });
}

/**
 * A new, empty hotel for a customer who signed up with an access code:
 * account + one property + the standard roles, permissions, stations,
 * pick-lists, transaction codes and templates. Rooms, room types, rates and
 * taxes are entered by the hotel.
 */
export async function provisionHotel(db: AnyDb, h: { name: string; code: string; timezone: string; city?: string | null; region?: string | null; planPriceCents?: number | null; accessCodeId?: string | null }) {
  const out = await db.transaction(async (tx) => {
    const [org] = await tx.insert(s.organizations).values({ name: h.name, planPriceCents: h.planPriceCents ?? null, accessCodeId: h.accessCodeId ?? null }).returning();
    const [prop] = await tx.insert(s.properties).values({ organizationId: org!.id, code: h.code, name: h.name, timezone: h.timezone, city: h.city ?? null, region: h.region ?? null }).returning();
    await tx.insert(s.permissions).values(PERMISSIONS.map(([code, description, requiresApproval]) => ({ code, description, requiresApproval: !!requiresApproval }))).onConflictDoNothing();
    const roles: Record<string, string> = {};
    for (const [name, codes] of Object.entries(ROLES)) {
      const [role] = await tx.insert(s.roles).values({ organizationId: org!.id, name }).returning();
      roles[name] = role!.id;
      await tx.insert(s.rolePermissions).values(codes.map((permissionCode) => ({ roleId: role!.id, permissionCode })));
    }
    return { organizationId: org!.id, propertyId: prop!.id, ownerRoleId: roles.Owner! };
  });
  await ensureDefaults(db, out.propertyId);
  return out;
}
