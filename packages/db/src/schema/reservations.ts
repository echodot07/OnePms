import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { cents, createdAt, id, tstz, updatedAt } from "./common.js";
import { properties, users } from "./org.js";
import { rooms, roomTypes } from "./rooms.js";
import { guests } from "./guests.js";
import { channelCode, ratePlans } from "./rates.js";

export const companyAccounts = pgTable(
  "company_accounts",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    name: text("name").notNull(),
    code: text("code"),
    billingEmail: text("billing_email"),
    creditLimitCents: cents("credit_limit_cents"),
    directBillStatus: text("direct_bill_status").notNull().default("none"), // none | approved | suspended
    taxExemptId: text("tax_exempt_id"),
    contactName: text("contact_name"),
    phone: text("phone"),
    address: text("address"),
    /** Negotiated rate code used when booking for this company. */
    ratePlanId: uuid("rate_plan_id").references(() => ratePlans.id),
    notes: text("notes"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: tstz("updated_at"),
  },
  (t) => [index("company_accounts_property_idx").on(t.propertyId, t.name)],
);

export const groupBlocks = pgTable("group_blocks", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  name: text("name").notNull(),
  code: text("code").notNull(),
  companyAccountId: uuid("company_account_id").references(() => companyAccounts.id),
  ratePlanId: uuid("rate_plan_id").references(() => ratePlans.id),
  startDate: date("start_date", { mode: "string" }).notNull(),
  endDate: date("end_date", { mode: "string" }).notNull(),
  /** Last day unbooked held rooms are kept; the day after, they go back on sale. */
  cutoffDate: date("cutoff_date", { mode: "string" }),
  /** Rooms held per room type id per night (startDate .. endDate − 1): { "<roomTypeId>": { "2026-10-01": 5 } } */
  allotment: jsonb("allotment").notNull().default({}),
  /** tentative | definite | cancelled. Cancelled groups hold nothing. */
  status: text("status").notNull().default("definite"),
  contactName: text("contact_name"),
  contactEmail: text("contact_email"),
  contactPhone: text("contact_phone"),
  notes: text("notes"),
  /** Set when the cutoff passed and unbooked rooms went back on sale. */
  releasedAt: tstz("released_at"),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
  updatedAt: tstz("updated_at"),
}, (t) => [
  uniqueIndex("group_blocks_property_code_uq").on(t.propertyId, t.code),
  check("group_blocks_status_ck", sql`${t.status} in ('tentative','definite','cancelled')`),
  check("group_blocks_dates_ck", sql`${t.endDate} > ${t.startDate}`),
]);

export const reservationStatus = pgEnum("reservation_status", [
  "tentative",
  "confirmed",
  "checked_in",
  "checked_out",
  "cancelled",
  "no_show",
]);

export const reservations = pgTable(
  "reservations",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    confirmationNumber: text("confirmation_number").notNull(),
    status: reservationStatus("status").notNull().default("confirmed"),
    primaryGuestId: uuid("primary_guest_id").notNull().references(() => guests.id),
    arrivalDate: date("arrival_date", { mode: "string" }).notNull(),
    departureDate: date("departure_date", { mode: "string" }).notNull(),
    adults: integer("adults").notNull().default(1),
    /** "Child over" in classic PMS terms (counts toward occupancy). */
    children: integer("children").notNull().default(0),
    childrenUnder: integer("children_under").notNull().default(0),
    channel: channelCode("channel").notNull().default("direct"),
    sourceCode: text("source_code"), // lookup list "source"
    marketCode: text("market_code"), // lookup list "market"
    /** Hold type (lookup list "hold_type"), e.g. CC. */
    guaranteeType: text("guarantee_type"),
    paymentType: text("payment_type"), // lookup list "payment_type"
    billingReference: text("billing_reference"),
    nextPaymentDue: date("next_payment_due", { mode: "string" }),
    eta: text("eta"), // expected arrival time, "HH:MM"
    travelAgent: text("travel_agent"),
    booker: text("booker"),
    corporateName: text("corporate_name"),
    /** Internal comments (not shown to the guest). */
    comments: text("comments"),
    /**
     * Rate choice. Not locked + no override = length-of-stay rule applies,
     * so changing the dates re-picks nightly/weekly/monthly.
     */
    ratePlanLocked: boolean("rate_plan_locked").notNull().default(false),
    rateOverrideCents: cents("rate_override_cents"),
    /** Set by a manager (e.g. government, non-profit): no room tax on any night charged while on. */
    taxExempt: boolean("tax_exempt").notNull().default(false),
    taxExemptReason: text("tax_exempt_reason"),
    /** Exemption certificate / tax ID from the guest or company. */
    taxExemptId: text("tax_exempt_id"),
    hasNoVehicle: boolean("has_no_vehicle").notNull().default(false),
    licensePlate: text("license_plate"),
    plateRegion: text("plate_region"),
    vehicleDescription: text("vehicle_description"),
    companyAccountId: uuid("company_account_id").references(() => companyAccounts.id),
    groupBlockId: uuid("group_block_id").references(() => groupBlocks.id),
    /** SHR / OTA references for matching modifications and cancellations. */
    crsConfirmation: text("crs_confirmation"),
    otaConfirmation: text("ota_confirmation"),
    /** SHR's reservation id (UniqueID); modifications and cancellations are matched on it. */
    externalReservationId: text("external_reservation_id"),
    /** The selling channel's own number (e.g. the Expedia itinerary), when SHR sends one. */
    channelConfirmation: text("channel_confirmation"),
    /** Made by the SHR mock test center: shown as TEST RESERVATION, left out of reports, removable. */
    isTest: boolean("is_test").notNull().default(false),
    /** Interface environment that created it (mock | shadow | uat | production); null = made in OnePMS. */
    integrationEnvironment: text("integration_environment"),
    /** Confirmation number from the previous PMS, for imported reservations. */
    legacyConfirmation: text("legacy_confirmation"),
    specialRequests: text("special_requests"),
    cancelledAt: tstz("cancelled_at"),
    cancellationReason: text("cancellation_reason"),
    checkedInAt: tstz("checked_in_at"),
    checkedOutAt: tstz("checked_out_at"),
    createdBy: uuid("created_by").references(() => users.id),
    /** Optimistic lock: incremented on every change, update fails if stale. */
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("reservations_property_conf_uq").on(t.propertyId, t.confirmationNumber),
    uniqueIndex("reservations_crs_conf_uq").on(t.propertyId, t.crsConfirmation),
    uniqueIndex("reservations_legacy_conf_uq").on(t.propertyId, t.legacyConfirmation),
    uniqueIndex("reservations_external_id_uq").on(t.propertyId, t.externalReservationId),
    index("reservations_arrival_idx").on(t.propertyId, t.arrivalDate),
    index("reservations_departure_idx").on(t.propertyId, t.departureDate),
    index("reservations_status_idx").on(t.propertyId, t.status),
    check("reservations_dates_valid", sql`${t.departureDate} > ${t.arrivalDate}`),
  ],
);

/**
 * One row per room on a reservation (a reservation can hold several rooms).
 * Room moves and extensions close the old row's dates and add a new row,
 * so history is kept.
 */
export const reservationRooms = pgTable(
  "reservation_rooms",
  {
    id: id(),
    reservationId: uuid("reservation_id").notNull().references(() => reservations.id),
    roomTypeId: uuid("room_type_id").notNull().references(() => roomTypes.id),
    ratePlanId: uuid("rate_plan_id").notNull().references(() => ratePlans.id),
    /** Null until a specific room is assigned. */
    roomId: uuid("room_id").references(() => rooms.id),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    state: text("state").notNull().default("active"), // active | moved | cancelled
    createdAt: createdAt(),
  },
  (t) => [
    index("reservation_rooms_res_idx").on(t.reservationId),
    index("reservation_rooms_room_idx").on(t.roomId, t.startDate),
    check("reservation_rooms_dates_valid", sql`${t.endDate} > ${t.startDate}`),
    // A GiST exclusion constraint (see sql/constraints.sql) stops two active
    // stays overlapping on the same physical room.
  ],
);

/** Nightly locked-in price per reservation room (what the guest was quoted). */
export const reservationNightlyRates = pgTable(
  "reservation_nightly_rates",
  {
    id: id(),
    reservationRoomId: uuid("reservation_room_id").notNull().references(() => reservationRooms.id),
    stayDate: date("stay_date", { mode: "string" }).notNull(),
    amountCents: cents("amount_cents").notNull(),
    overrideApprovalId: uuid("override_approval_id"),
    /** Rate code for this night when it differs from the room row's (set on the Rates & Taxes tab). */
    ratePlanId: uuid("rate_plan_id").references(() => ratePlans.id),
    /** Free night: $0, no tax. */
    isComplimentary: boolean("is_complimentary").notNull().default(false),
    /** Amount typed in by a manager instead of the rate code's price. */
    isOverride: boolean("is_override").notNull().default(false),
    /** Hide the rate on guest paperwork (e.g. company-paid stays). */
    isConfidential: boolean("is_confidential").notNull().default(false),
  },
  (t) => [uniqueIndex("reservation_nightly_rates_uq").on(t.reservationRoomId, t.stayDate)],
);

/** Everyone staying in the room (not just the booker). */
export const reservationOccupants = pgTable("reservation_occupants", {
  id: id(),
  reservationId: uuid("reservation_id").notNull().references(() => reservations.id),
  guestId: uuid("guest_id").notNull().references(() => guests.id),
  role: text("role").notNull().default("occupant"), // primary | occupant
});

/** Append-only log of every status change on a reservation. */
export const reservationEvents = pgTable(
  "reservation_events",
  {
    id: id(),
    reservationId: uuid("reservation_id").notNull().references(() => reservations.id),
    eventType: text("event_type").notNull(), // created, modified, checked_in, moved, extended, cancelled, no_show ...
    fromStatus: reservationStatus("from_status"),
    toStatus: reservationStatus("to_status"),
    details: jsonb("details").notNull().default({}),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    actorSystem: text("actor_system"), // "shr", "night_audit"
    createdAt: createdAt(),
  },
  (t) => [index("reservation_events_res_idx").on(t.reservationId, t.createdAt)],
);
