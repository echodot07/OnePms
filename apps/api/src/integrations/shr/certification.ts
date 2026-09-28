/**
 * Certification Center: OnePMS's own checklist of SHR Generic HTNG tests,
 * with MOCK results (from the Test Center) and UAT results (recorded by
 * the owner during SHR's UAT). This is NOT SHR's certification: only SHR
 * can approve the interface for production.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Connection } from "./config.js";
import { validateMappings } from "./mappings.js";
import { CERTIFICATION, mockDataCount } from "./testCenter.js";

const MAPPING_REASONS = ["unknown_room_code", "unknown_rate_code", "unknown_source", "unknown_guarantee", "unknown_room_mapping"];

export async function certificationSummary(db: Db, conn: Connection) {
  const rows = await db.select().from(s.integrationCertificationResults).where(and(eq(s.integrationCertificationResults.propertyId, conn.propertyId), eq(s.integrationCertificationResults.integrationId, conn.id)));
  const find = (env: string, key: string) => rows.find((r) => r.environment === env && r.testKey === key) ?? null;
  const items = CERTIFICATION.map((c) => ({
    section: c.section, key: c.key, label: c.label, tests: c.tests,
    mock: find("mock", c.key)?.status ?? null, uat: find("uat", c.key)?.status ?? null,
    uatEvidence: find("uat", c.key)?.evidence ?? null, uatRecordedAt: find("uat", c.key)?.recordedAt ?? null,
  }));
  const count = (env: "mock" | "uat", list = items) => ({ passed: list.filter((i) => i[env] === "passed").length, total: list.length });
  const sections = [...new Set(items.map((i) => i.section))].map((section) => {
    const list = items.filter((i) => i.section === section);
    return { section, mock: count("mock", list), uat: count("uat", list) };
  });
  const readiness = await productionReadiness(db, conn, items);
  return {
    items, sections, mock: count("mock"), uat: count("uat"), productionReady: readiness.ready, reasons: readiness.reasons,
    uatCompletedAt: conn.uatCompletedAt, productionActivatedAt: conn.productionActivatedAt,
    note: "OnePMS's own checklist. It is not SHR certification; only SHR can approve the interface for production.",
  };
}

/** Everything production activation requires. Reasons are shown to the owner. */
export async function productionReadiness(db: Db, conn: Connection, items?: { mock: string | null; uat: string | null }[]) {
  const list = items ?? (await certificationSummary(db, conn)).items;
  const reasons: string[] = [];
  // Production endpoint, username and password are typed in on activation (explicit production credentials).
  if (!conn.hotelCode) reasons.push("Hotel code is missing");
  if (!conn.inboundUsername || !conn.inboundPasswordEnc) reasons.push("Inbound (SHR → OnePMS) credentials aren't saved");
  const v = await validateMappings(db, conn.propertyId);
  if (v.invalid) reasons.push(`${v.invalid} mapping(s) point at something that no longer exists`);
  const [open] = await db.select({ n: sql<number>`count(*)::int` }).from(s.crsDeadLetters).where(and(eq(s.crsDeadLetters.propertyId, conn.propertyId), isNull(s.crsDeadLetters.resolvedAt), inArray(s.crsDeadLetters.reason, MAPPING_REASONS),
    sql`exists (select 1 from crs_messages m where m.id = ${s.crsDeadLetters.crsMessageId} and not m.is_test)`));
  if ((open?.n ?? 0) > 0) reasons.push(`${open!.n} open mapping error(s)`);
  const mockDone = list.filter((i) => i.mock === "passed").length;
  if (mockDone < list.length) reasons.push(`Mock tests: ${mockDone} of ${list.length} passed`);
  const uatDone = list.filter((i) => i.uat === "passed").length;
  if (uatDone < list.length) reasons.push(`UAT: ${uatDone} of ${list.length} passed`);
  if (!conn.uatCompletedAt) reasons.push("UAT hasn't been marked complete");
  const mock = await mockDataCount(db, conn.propertyId);
  if (mock) reasons.push(`${mock} mock test reservation(s) still in the database (Test Center → Delete Mock Test Data)`);
  return { ready: reasons.length === 0, reasons };
}
