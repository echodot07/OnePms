/**
 * Guest documents: owner-editable templates (registration card, guest
 * agreement, folio and receipt layouts) with version history, and signed
 * documents frozen at signing time.
 *
 * A signed document keeps its own copy of the text and data it was signed
 * with, so editing a template later never changes what a guest signed.
 */
import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAt, id, tstz, updatedAt } from "./common.js";
import { properties, users } from "./org.js";
import { guests } from "./guests.js";
import { reservations } from "./reservations.js";
import { folios } from "./finance.js";
import { devices, secureFiles } from "./devices.js";

export const documentTemplates = pgTable(
  "document_templates",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    kind: text("kind").notNull(), // registration_card | guest_agreement | folio | receipt
    name: text("name").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    /** The version used for new documents. */
    currentVersion: integer("current_version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("document_templates_kind_idx").on(t.propertyId, t.kind)],
);

/** Every saved edit is a new version. Versions are never changed (trigger). */
export const documentTemplateVersions = pgTable(
  "document_template_versions",
  {
    id: id(),
    templateId: uuid("template_id").notNull().references(() => documentTemplates.id),
    version: integer("version").notNull(),
    /** Layout: title, blocks (fields, text, checkboxes, signature, employee), options. */
    content: jsonb("content").notNull(),
    note: text("note"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("document_template_versions_uq").on(t.templateId, t.version)],
);

/** Append-only. The rendered data and answers are frozen when signed. */
export const signedDocuments = pgTable(
  "signed_documents",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    templateId: uuid("template_id").notNull().references(() => documentTemplates.id),
    templateVersionId: uuid("template_version_id").notNull().references(() => documentTemplateVersions.id),
    templateVersion: integer("template_version").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    reservationId: uuid("reservation_id").references(() => reservations.id),
    guestId: uuid("guest_id").references(() => guests.id),
    folioId: uuid("folio_id").references(() => folios.id),
    /** Template content + merged values + checkbox answers, exactly as shown to the guest. */
    snapshot: jsonb("snapshot").notNull(),
    signerName: text("signer_name").notNull(),
    signatureFileId: uuid("signature_file_id").notNull().references(() => secureFiles.id),
    /** SHA-256 of snapshot + signature: proves the document wasn't altered. */
    sha256: text("sha256").notNull(),
    method: text("method").notNull(), // screen | pad | phone
    deviceId: uuid("device_id").references(() => devices.id),
    testMode: boolean("test_mode").notNull().default(false),
    signedAt: tstz("signed_at").notNull(),
    collectedBy: uuid("collected_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("signed_documents_reservation_idx").on(t.reservationId), index("signed_documents_guest_idx").on(t.guestId)],
);
