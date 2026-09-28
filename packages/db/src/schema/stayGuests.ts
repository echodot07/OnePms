/**
 * Additional guests on a reservation (people sharing the room besides the
 * booker), usually added at the desk from a scanned ID with a photo.
 * Removing someone keeps the row (removed_at + reason) for the history.
 */
import { index, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createdAt, id, tstz } from "./common.js";
import { properties, users } from "./org.js";
import { guests } from "./guests.js";
import { reservations } from "./reservations.js";
import { idScans, secureFiles } from "./devices.js";

export const reservationGuests = pgTable(
  "reservation_guests",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    reservationId: uuid("reservation_id").notNull().references(() => reservations.id),
    guestId: uuid("guest_id").notNull().references(() => guests.id),
    /** The ID scan they were added with (if any). */
    idScanId: uuid("id_scan_id").references(() => idScans.id),
    /** Photo taken at the desk when they were added (encrypted). */
    photoFileId: uuid("photo_file_id").references(() => secureFiles.id),
    addedBy: uuid("added_by").references(() => users.id),
    addedAt: createdAt(),
    removedAt: tstz("removed_at"),
    removedBy: uuid("removed_by").references(() => users.id),
    removeReason: text("remove_reason"),
  },
  (t) => [
    index("reservation_guests_res_idx").on(t.reservationId),
    uniqueIndex("reservation_guests_active_uq").on(t.reservationId, t.guestId).where(sql`removed_at is null`),
  ],
);
