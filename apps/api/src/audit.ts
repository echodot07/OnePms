import { desc, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { sha256 } from "./auth.js";

export interface AuditInput {
  propertyId: string | null;
  actorUserId: string | null;
  actorSystem?: string;
  action: string;
  subjectType: string;
  subjectId?: string | null;
  before?: unknown;
  after?: unknown;
  ipAddress?: string;
}

/** JSON with sorted keys, so a row read back from jsonb re-hashes identically. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/**
 * Appends to the tamper-evident change history. Call inside the same
 * transaction as the change so both succeed or fail together.
 */
export async function writeAudit(tx: Db, e: AuditInput) {
  // One writer at a time so the hash chain has no forks.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('onepms_audit_log'))`);
  const [last] = await tx.select({ hash: s.auditLog.hash }).from(s.auditLog).orderBy(desc(s.auditLog.seq)).limit(1);
  const prevHash = last?.hash ?? null;
  const body = canonicalJson([prevHash, e.propertyId, e.actorUserId, e.actorSystem ?? null, e.action, e.subjectType, e.subjectId ?? null, e.before ?? null, e.after ?? null]);
  await tx.insert(s.auditLog).values({
    propertyId: e.propertyId,
    actorUserId: e.actorUserId,
    actorSystem: e.actorSystem ?? null,
    action: e.action,
    subjectType: e.subjectType,
    subjectId: e.subjectId ?? null,
    before: e.before ?? null,
    after: e.after ?? null,
    ipAddress: e.ipAddress ?? null,
    prevHash,
    hash: sha256(body),
  });
}
