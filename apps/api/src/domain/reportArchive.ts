/**
 * Night audit report archive. When a day closes, all 20 audit reports are
 * saved exactly as they were at that moment. Re-archiving a date adds a
 * new version; earlier versions are never changed (database trigger).
 */
import { and, asc, desc, eq, max } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { AUDIT_REPORTS, runAuditReport, type ReportOut } from "./auditReports.js";
import { addDays } from "./dates.js";

/** Runs every audit report for a closed business date and stores them as the next version. */
export async function archiveAuditReports(db: Db, propertyId: string, closedDate: string, userId: string | null) {
  const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
  const params = { date: closedDate, from: closedDate, to: closedDate, businessDate: addDays(closedDate, 1), timezone: p!.tz, days: 7, limitCents: 50_000 };
  const outs: ReportOut[] = [];
  for (const def of AUDIT_REPORTS) outs.push(await runAuditReport(db, propertyId, def.id, params));
  return db.transaction(async (tx) => {
    const [m] = await tx.select({ v: max(s.reportArchives.version) }).from(s.reportArchives)
      .where(and(eq(s.reportArchives.propertyId, propertyId), eq(s.reportArchives.businessDate, closedDate)));
    const version = (m?.v ?? 0) + 1;
    await tx.insert(s.reportArchives).values(outs.map((o) => ({ propertyId, businessDate: closedDate, reportId: o.id, version, data: o, createdBy: userId })));
    return { version, count: outs.length };
  });
}

/** Archived business dates, newest first, with their versions. */
export async function archiveIndex(db: Db, propertyId: string, limit = 120) {
  const rows = await db.selectDistinct({ d: s.reportArchives.businessDate, v: s.reportArchives.version, at: s.reportArchives.createdAt, by: s.users.displayName })
    .from(s.reportArchives).leftJoin(s.users, eq(s.users.id, s.reportArchives.createdBy))
    .where(eq(s.reportArchives.propertyId, propertyId)).orderBy(desc(s.reportArchives.businessDate), desc(s.reportArchives.version)).limit(limit * 25);
  const byDate = new Map<string, { businessDate: string; versions: { version: number; createdAt: Date; by: string | null }[] }>();
  for (const r of rows) {
    const e = byDate.get(r.d) ?? { businessDate: r.d, versions: [] };
    if (!e.versions.some((x) => x.version === r.v)) e.versions.push({ version: r.v, createdAt: r.at, by: r.by });
    byDate.set(r.d, e);
  }
  return [...byDate.values()].slice(0, limit);
}

export async function archivedReport(db: Db, propertyId: string, date: string, reportId: string, version?: number) {
  const rows = await db.select().from(s.reportArchives)
    .where(and(eq(s.reportArchives.propertyId, propertyId), eq(s.reportArchives.businessDate, date), eq(s.reportArchives.reportId, reportId)))
    .orderBy(asc(s.reportArchives.version));
  const row = version ? rows.find((r) => r.version === version) : rows.at(-1);
  return row ? { ...row, data: row.data as ReportOut, versions: rows.map((r) => r.version) } : null;
}
