/**
 * Shift4 certification workspace: the status record the Owner keeps, the
 * checklist, the API Analyst's official test script (imported), and the
 * production gate. OnePMS never marks itself certified: only an approval
 * recorded by the Owner (with Shift4's approval date, analyst and approver)
 * can open production.
 */
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { SecretBox } from "../../mfa.js";
import { clientGuid } from "./config.js";
import { activeToken, certificationStatus, ensureShift4Connection } from "./processor.js";
import { TESTS } from "./testCenter.js";

export const DISCLAIMER = "Passing OnePMS internal tests does NOT constitute Shift4 certification. Final certification requires approval by Shift4. Internal test results do not constitute Shift4 certification. Official certification requires completion and approval of the test script supplied by the assigned Shift4 API Analyst.";
export const STATUSES = ["not_started", "development", "ready", "in_progress", "changes_required", "approved", "production_enabled"] as const;
export const CHECKLIST: [string, string][] = [
  ["analyst_assigned", "Shift4 API Analyst assigned"], ["guid_received", "Client GUID received"], ["cert_token_received", "Certification Auth Token received"],
  ["script_received", "Test script received"], ["test_merchant", "Test merchant configured"], ["cert_terminal", "Test device provisioned"],
  ["auth_passed", "Authentication tests complete"], ["payments_passed", "Transaction tests complete"], ["hotel_passed", "Hotel workflow tests complete"],
  ["failure_passed", "Error tests complete"], ["device_passed", "Device tests complete"], ["evidence_submitted", "Evidence submitted"],
  ["feedback_received", "Shift4 feedback received"], ["corrections_done", "Corrections completed"], ["approval_received", "Final Shift4 approval received"],
];
export const CONFIRM_PRODUCTION = "ACTIVATE SHIFT4 PRODUCTION";

export async function ensureCertStatus(db: Db, propertyId: string) {
  const c = await certificationStatus(db, propertyId);
  if (c) return c;
  await db.insert(s.shift4CertificationStatus).values({ propertyId }).onConflictDoNothing();
  return (await certificationStatus(db, propertyId))!;
}

/** Latest result of every test (internal + imported script items) per mode. */
export async function testResults(db: Db, propertyId: string) {
  const script = await db.select().from(s.shift4CertificationTests).where(eq(s.shift4CertificationTests.propertyId, propertyId)).orderBy(s.shift4CertificationTests.createdAt);
  const runs = await db.select().from(s.shift4CertificationRuns).where(eq(s.shift4CertificationRuns.propertyId, propertyId)).orderBy(desc(s.shift4CertificationRuns.createdAt));
  const latest = (key: string, mode: string) => runs.find((r) => r.testKey === key && r.mode === mode) ?? null;
  const show = (r: (typeof runs)[number] | null) => (r ? { result: r.result, at: r.createdAt, id: r.id } : { result: "not_run" as const, at: null, id: null });
  return {
    internal: TESTS.map((t) => ({ key: t.key, section: t.section, label: t.label, device: !!t.device, mockAvailable: t.mock, certification: t.certification === true ? "runnable" : "blocked", blockedWhy: t.blockedWhy ?? null,
      mock: show(latest(t.key, "mock")), cert: show(latest(t.key, "certification")) })),
    script: script.filter((t) => t.source === "script").map((t) => ({ key: t.key, ref: t.scriptRef, section: t.section, label: t.label, description: t.description, requiresDevice: t.requiresDevice,
      manual: show(latest(t.key, "manual")), evidence: latest(t.key, "manual")?.evidence ?? null })),
  };
}

/** Everything production needs; each missing item is a plain reason. */
export async function productionReadiness(db: Db, secrets: SecretBox, propertyId: string) {
  const c = await ensureCertStatus(db, propertyId);
  const reasons: string[] = [];
  if (!["approved", "production_enabled"].includes(c.status)) reasons.push("Certification status isn't APPROVED");
  if (!c.approvalDate) reasons.push("Certification approval date isn't recorded");
  if (!c.analystName) reasons.push("Shift4 API Analyst name isn't recorded");
  if (!c.approvedBy) reasons.push("\"Approved by\" isn't recorded");
  if (!clientGuid()) reasons.push("OnePMS Client GUID isn't configured on the server (TODO(SHIFT4-ANALYST))");
  if (!(await activeToken(db, secrets, propertyId, "production"))) reasons.push("No production merchant Access Token (exchange the production Auth Token)");
  const checklist = (c.checklist ?? {}) as Record<string, { done?: boolean }>;
  const open = CHECKLIST.filter(([k]) => !checklist[k]?.done).map(([, l]) => l);
  if (open.length) reasons.push(`Checklist not complete: ${open.join(", ")}`);
  const script = (await testResults(db, propertyId)).script;
  const notPassed = script.filter((x) => x.manual.result !== "passed");
  if (!script.length) reasons.push("The official test script hasn't been imported");
  else if (notPassed.length) reasons.push(`${notPassed.length} official script item(s) not recorded as passed`);
  const [openErr] = await db.select({ id: s.shift4Errors.id }).from(s.shift4Errors)
    .where(and(eq(s.shift4Errors.propertyId, propertyId), isNull(s.shift4Errors.resolvedAt), eq(s.shift4Errors.isTest, false), isNull(s.shift4Errors.environment), inArray(s.shift4Errors.kind, ["unknown_result", "timeout", "communication", "http_5xx", "partial_approval"]))).limit(1);
  if (openErr) reasons.push("Payments waiting for reconciliation (Errors tab)");
  const conn = await ensureShift4Connection(db, propertyId);
  return { ready: reasons.length === 0, reasons, environment: conn.environment };
}

/** "REF | Section | Description" per line (tab or | separated), or JSON [{ ref, section, description }]. */
export function parseScript(text: string) {
  const t = text.trim();
  let items: { ref: string; section: string; description: string; requiresDevice?: boolean }[] = [];
  if (t.startsWith("[")) {
    const j = JSON.parse(t);
    if (!Array.isArray(j)) throw new Error("Expected a list");
    items = j.map((x: any) => ({ ref: String(x.ref ?? x.id ?? "").trim(), section: String(x.section ?? "General").trim(), description: String(x.description ?? x.label ?? "").trim(), requiresDevice: !!x.requiresDevice }));
  } else {
    items = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
      const [ref, section, ...rest] = l.split(/\s*[|\t]\s*/);
      return { ref: (ref ?? "").trim(), section: (section ?? "General").trim() || "General", description: rest.join(" ").trim() || (section ?? "").trim() };
    });
  }
  items = items.filter((x) => x.ref && x.description);
  if (!items.length) throw new Error("No test items found. Use one line per item: REF | Section | Description");
  if (items.length > 500) throw new Error("At most 500 items");
  const refs = new Set<string>();
  for (const x of items) {
    if (x.ref.length > 40 || x.section.length > 80 || x.description.length > 1000) throw new Error(`Item ${x.ref}: too long`);
    if (refs.has(x.ref)) throw new Error(`Item ${x.ref} appears twice`);
    refs.add(x.ref);
  }
  return items.map((x) => ({ ...x, requiresDevice: x.requiresDevice ?? /device|terminal|emv|contactless|card.present|swipe|dip|tap/i.test(`${x.section} ${x.description}`) }));
}
