/**
 * Settlement lock: even signed in, staff type their password again to open
 * Settlement (card batches, totals, reconciliation). The unlock belongs to
 * this sign-in only and ends after the hotel's idle limit (Settlement
 * settings: "Ask for the password", "Lock again after … minutes").
 */
import { eq } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError, type AuthContext } from "../auth.js";
import { interfaceConfig } from "./interfaces.js";

export async function settlementLockState(db: Db, auth: AuthContext) {
  const cfg = (await interfaceConfig(db, auth.propertyId, "settlement")).settings;
  if (!cfg.requirePassword) return { required: false, unlocked: true, until: null as Date | null, minutes: cfg.unlockMinutes };
  const [row] = await db.select({ at: s.sessions.settlementUnlockedAt }).from(s.sessions).where(eq(s.sessions.id, auth.sessionId));
  const until = row?.at ? new Date(row.at.getTime() + cfg.unlockMinutes * 60_000) : null;
  return { required: true, unlocked: !!until && until > new Date(), until, minutes: cfg.unlockMinutes };
}

/** Throws 423 while Settlement is locked; otherwise restarts the idle timer. */
export async function requireSettlementUnlocked(db: Db, auth: AuthContext) {
  const st = await settlementLockState(db, auth);
  if (!st.required) return;
  if (!st.unlocked) throw new HttpError(423, "Settlement is locked. Enter your password to open it.", { settlementLocked: true });
  await db.update(s.sessions).set({ settlementUnlockedAt: new Date() }).where(eq(s.sessions.id, auth.sessionId));
}
