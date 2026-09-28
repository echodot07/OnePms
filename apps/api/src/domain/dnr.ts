/**
 * Do-not-rent: is this person (new booking or check-in) someone the hotel
 * already flagged, maybe under another profile? A return guest is matched
 * on email, phone, name + birthday, or last name + ID last 4 ("strong":
 * a manager must allow the stay). The same first and last name alone is a
 * "name" match: staff confirm it's a different person.
 */
import { and, eq, ne, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../auth.js";

export type Person = {
  firstName?: string | null | undefined; lastName?: string | null | undefined; email?: string | null | undefined;
  phone?: string | null | undefined; dateOfBirth?: string | null | undefined; idLast4?: string | null | undefined;
};
export type DnrMatch = { guestId: string; name: string; reason: string | null; matchedOn: string[]; strength: "strong" | "name" };

const digits = (v: string | null | undefined) => (v ?? "").replace(/\D/g, "").slice(-10);
const low = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

export async function findDnrMatches(db: Db, propertyId: string, p: Person, excludeGuestId?: string | null): Promise<DnrMatch[]> {
  const flagged = await db.select().from(s.guests).where(and(
    eq(s.guests.propertyId, propertyId), eq(s.guests.isDoNotRent, true), excludeGuestId ? ne(s.guests.id, excludeGuestId) : sql`true`,
  ));
  const out: DnrMatch[] = [];
  for (const g of flagged) {
    const on: string[] = [];
    const sameName = !!p.firstName && !!p.lastName && low(g.firstName) === low(p.firstName) && low(g.lastName) === low(p.lastName);
    if (p.email && g.email && low(g.email) === low(p.email)) on.push("email");
    if (digits(p.phone).length >= 7 && digits(g.phone) === digits(p.phone)) on.push("phone");
    if (sameName && p.dateOfBirth && g.dateOfBirth === p.dateOfBirth) on.push("name and date of birth");
    if (p.idLast4 && g.idLast4 && g.idLast4 === p.idLast4 && low(g.lastName) === low(p.lastName)) on.push("last name and ID");
    if (on.length) out.push({ guestId: g.id, name: `${g.firstName} ${g.lastName}`, reason: g.doNotRentReason, matchedOn: on, strength: "strong" });
    else if (sameName) out.push({ guestId: g.id, name: `${g.firstName} ${g.lastName}`, reason: g.doNotRentReason, matchedOn: ["same name"], strength: "name" });
  }
  return out;
}

/**
 * Stops a booking or check-in that matches a do-not-rent guest until staff
 * acknowledge it. A strong match can only be allowed by someone with the
 * do-not-rent permission (manager).
 */
export async function assertNoDnr(db: Db, propertyId: string, p: Person, excludeGuestId: string | null, acknowledged: boolean, permissions: Set<string>) {
  const matches = await findDnrMatches(db, propertyId, p, excludeGuestId);
  if (!matches.length) return [];
  const strong = matches.some((m) => m.strength === "strong");
  if (acknowledged && (!strong || permissions.has("guest.do_not_rent"))) return matches;
  const first = matches[0]!;
  const msg = `${first.name} is on the do-not-rent list${first.reason ? `: ${first.reason}` : ""} (matched on ${first.matchedOn.join(", ")}).`;
  if (acknowledged && strong) throw new HttpError(403, `${msg} Only a manager can allow this stay.`, { dnrMatches: matches });
  throw new HttpError(409, msg, { dnrMatches: matches, canOverride: !strong || permissions.has("guest.do_not_rent") });
}
