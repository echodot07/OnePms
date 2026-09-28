import { boolean, date, index, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, updatedAt } from "./common.js";
import { properties } from "./org.js";

export const guests = pgTable(
  "guests",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    firstName: text("first_name").notNull(),
    /** Latest desk photo (secure_files id, encrypted). */
    photoFileId: uuid("photo_file_id"),
    lastName: text("last_name").notNull(),
    email: text("email"),
    phone: text("phone"),
    phoneType: text("phone_type"), // lookup list "phone_type"
    address: text("address"),
    city: text("city"),
    region: text("region"),
    postalCode: text("postal_code"),
    country: text("country").default("US"),
    /** ID type + last 4 digits only (full ID numbers are never stored). */
    idType: text("id_type"),
    idLast4: text("id_last4"),
    dateOfBirth: date("date_of_birth", { mode: "string" }),
    companyName: text("company_name"),
    vipCode: text("vip_code"), // lookup list "vip"
    isDoNotRent: boolean("is_do_not_rent").notNull().default(false),
    doNotRentReason: text("do_not_rent_reason"),
    notes: text("notes"),
    marketingOptIn: boolean("marketing_opt_in").notNull().default(false),
    emailOptOut: boolean("email_opt_out").notNull().default(false),
    optOutReason: text("opt_out_reason"), // lookup list "opt_out_reason"
    communicationOptIn: boolean("communication_opt_in").notNull().default(false),
    doNotShare: boolean("do_not_share").notNull().default(false),
    isPrivate: boolean("is_private").notNull().default(false),
    defaultPaymentType: text("default_payment_type"),
    /** Where the record came from: "onepms", "shr", "jonas_import". */
    source: text("source").notNull().default("onepms"),
    externalRef: text("external_ref"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("guests_property_name_idx").on(t.propertyId, t.lastName, t.firstName),
    index("guests_property_email_idx").on(t.propertyId, t.email),
    index("guests_property_phone_idx").on(t.propertyId, t.phone),
  ],
);

/** ID documents. Only the last 4 digits are kept; a scan (if any) lives in documents. */
export const guestIdentifications = pgTable("guest_identifications", {
  id: id(),
  guestId: uuid("guest_id").notNull().references(() => guests.id),
  idType: text("id_type").notNull(), // drivers_license, passport, state_id
  issuingRegion: text("issuing_region"),
  numberLast4: text("number_last4"),
  /** Full ID number, encrypted; shown only to staff allowed to see ID details. */
  numberEnc: text("number_enc"),
  expiresOn: date("expires_on", { mode: "string" }),
  verifiedAt: date("verified_at", { mode: "string" }),
  idScanId: uuid("id_scan_id"),
  verifiedBy: uuid("verified_by"),
  createdAt: createdAt(),
});

export const guestAddresses = pgTable("guest_addresses", {
  id: id(),
  guestId: uuid("guest_id").notNull().references(() => guests.id),
  line1: text("line1").notNull(),
  line2: text("line2"),
  city: text("city").notNull(),
  region: text("region"),
  postalCode: text("postal_code"),
  country: text("country").notNull().default("US"),
  isPrimary: boolean("is_primary").notNull().default(true),
  createdAt: createdAt(),
});

export const guestVehicles = pgTable("guest_vehicles", {
  id: id(),
  guestId: uuid("guest_id").notNull().references(() => guests.id),
  plate: text("plate").notNull(),
  plateRegion: text("plate_region"),
  make: text("make"),
  model: text("model"),
  color: text("color"),
  createdAt: createdAt(),
});
