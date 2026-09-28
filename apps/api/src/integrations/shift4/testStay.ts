/**
 * Test stays for the Shift4 Test Centers: a TEST reservation (3 nights at
 * $79) with a folio, so test payments can be linked to a reservation and
 * folio and opened from the results. Marked is_test (TEST badge, left out of
 * counts, audits and reports), 30 days out so it never sits on tonight's desk,
 * and given no room so it holds no inventory. No folio charges or payments
 * are posted: Shift4 test money never reaches the hotel's ledgers.
 */
import { and, eq, like } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { addDays } from "../../domain/dates.js";
import { getOrCreateFolio } from "../../domain/folio.js";
import { newConfirmation } from "../../routes/reservations.js";

export const TEST_STAY = { nights: 3, nightlyCents: 7900, roomCents: 23700, securityCents: 10000, authorizationCents: 33700, extensionCents: 7900, checkoutCents: 31600 } as const;
const ENV = "shift4_test";

/** A new TEST reservation + folio for one test run. */
export async function createTestStay(db: Db, propertyId: string, userId: string | null, lastName: "SHIFT4 TEST GUEST" | "SHIFT4 SANDBOX GUEST") {
  const [bd] = await db.select().from(s.businessDates).where(eq(s.businessDates.propertyId, propertyId));
  const today = bd?.currentDate ?? new Date().toISOString().slice(0, 10);
  const arrival = addDays(today, 30);
  return db.transaction(async (tx) => {
    const [g] = await tx.insert(s.guests).values({ propertyId, firstName: "TEST", lastName }).returning();
    const [res] = await tx.insert(s.reservations).values({
      propertyId, confirmationNumber: newConfirmation(), primaryGuestId: g!.id, arrivalDate: arrival, departureDate: addDays(arrival, TEST_STAY.nights),
      rateOverrideCents: TEST_STAY.nightlyCents, comments: `Shift4 test stay: 3 nights × $79 = $237 + $100 security = $337 authorization`,
      isTest: true, integrationEnvironment: ENV, externalReservationId: `SHIFT4-TEST-${Date.now()}`, createdBy: userId,
    }).returning();
    await tx.insert(s.reservationOccupants).values({ reservationId: res!.id, guestId: g!.id, role: "primary" });
    const folio = await getOrCreateFolio(tx as unknown as Db, propertyId, res!.id);
    return { reservation: res!, folio, guest: g! };
  });
}

/** Removes Shift4 test stays from view (kept for the history, like SHR mock data). */
export async function removeTestStays(db: Db, propertyId: string) {
  const rows = await db.update(s.reservations).set({ integrationEnvironment: `${ENV}_removed`, status: "cancelled", cancelledAt: new Date(), cancellationReason: "Shift4 test data cleared", updatedAt: new Date() })
    .where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.isTest, true), eq(s.reservations.integrationEnvironment, ENV), like(s.reservations.externalReservationId, "SHIFT4-TEST-%"))).returning({ id: s.reservations.id });
  return rows.length;
}
