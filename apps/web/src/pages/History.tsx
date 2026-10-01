import { useState } from "react";
import { Loading, PageHead, useLoad } from "../ui";
import { SmartTable } from "../smartTable";

const LABELS: Record<string, string> = {
  "setup.owner_created": "Owner account created",
  "auth.login": "Signed in",
  "auth.login_failed": "Failed sign-in",
  "auth.password_changed": "Changed password",
  "settings.property_updated": "Hotel settings changed",
  "tax.created": "Tax added",
  "tax.new_version": "Tax rate changed",
  "tax.ended": "Tax ended",
  "room_type.created": "Room type added",
  "room_type.updated": "Room type changed",
  "room.created": "Room added",
  "room.bulk_created": "Rooms added",
  "room.removed": "Room removed",
  "group.created": "Group created",
  "group.updated": "Group changed",
  "group.released": "Group rooms released",
  "company.created": "Company account added",
  "company.updated": "Company account changed",
  "website.updated": "Website settings changed",
  "revenue.applied": "Revenue prices accepted",
  "ota_direct.updated": "Direct OTA connection changed",
  "ota_direct.test_booking": "Direct OTA test booking",
  "settings.revenue_updated": "Revenue rules changed",
  "room.updated": "Room changed",
  "room.status_changed": "Room status changed",
  "role.created": "Role added",
  "role.permissions_changed": "Role permissions changed",
  "user.created": "Staff added",
  "user.updated": "Staff changed",
  "folio.charge_posted": "Charge posted",
  "folio.entry_reversed": "Charge reversed",
  "folio.entry_adjusted": "Charge adjusted",
  "folio.transferred": "Folio transfer",
  "payment.taken": "Payment taken",
  "payment.authorized": "Card authorized",
  "payment.refunded": "Refund",
  "payment.voided": "Payment voided",
  "deposit.collected": "Deposit collected",
  "deposit.returned": "Deposit returned",
  "cash.shift_opened": "Cash drawer opened",
  "cash.shift_closed": "Cash drawer closed",
  "night_audit.day_closed": "Day closed",
  "rate_plan.created": "Rate code added",
  "rate_plan.updated": "Rate code changed",
  "rate_plan.prices_changed": "Rate prices changed",
  "lookup.created": "List option added",
  "lookup.updated": "List option changed",
  "housekeeping.generated": "Housekeeping list built",
  "guest.created": "Guest added",
  "guest.updated": "Guest changed",
  "guest.do_not_rent_changed": "Do-not-rent changed",
  "rates.daily_changed": "Daily prices changed",
  "rates.restrictions_changed": "Restrictions changed",
  "import.uploaded": "Import file uploaded",
  "import.committed": "Previous PMS data imported",
  "reservation.modified": "Reservation edited",
  "reservation.rate_changed": "Rate changed",
  "reservation.rates_changed": "Nightly rates changed",
  "reservation.tax_exempt_changed": "Tax exempt changed",
  "reservation.check_in_undone": "Check-in undone",
  "reservation.reinstated": "Reservation reinstated",
  "maintenance.created": "Work order created",
  "maintenance.updated": "Work order updated",
  "mfa.enabled": "Two-factor turned on",
  "mfa.disabled": "Two-factor turned off",
  "auth.mfa_failed": "Wrong two-factor code",
  "auth.mfa_recovery_used": "Backup code used to sign in",
};

export function History() {
  const [showLogins, setShowLogins] = useState(false);
  const { data, error } = useLoad<any[]>("/audit-log?limit=300");
  if (!data) return <Loading error={error} />;
  const rows = data.filter((e) => showLogins || !e.action.startsWith("auth.login"));
  return (
    <>
      <PageHead eyebrow="Management" title="Change History" sub="Every change, who made it and when. This list can't be edited or deleted." />
      <div className="panel">
        <div className="panel-head">
          <h2>Latest {rows.length}</h2>
          <label className="check" style={{ margin: 0 }}><input type="checkbox" checked={showLogins} onChange={(e) => setShowLogins(e.target.checked)} /> Show sign-ins</label>
        </div>
        <SmartTable id="history-1"><table className="data-table">
          <thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead>
          <tbody>{rows.map((e) => (
            <tr key={e.seq} className={e.action === "auth.login_failed" ? "row-warn" : ""}>
              <td style={{ whiteSpace: "nowrap" }}>{new Date(e.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })}</td>
              <td style={{ whiteSpace: "nowrap" }}>{e.actor ?? (e.action === "auth.login_failed" ? e.subjectId : "System")}</td>
              <td style={{ whiteSpace: "nowrap" }}><b>{LABELS[e.action] ?? e.action}</b></td>
              <td className="cell-details">{summarize(e)}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </div>
    </>
  );
}

const SKIP = ["id", "propertyId", "organizationId", "createdBy", "createdAt", "updatedAt", "sortOrder"];
/** Plain names for common fields; others become "Room type id" style words. */
const FIELD: Record<string, string> = { isActive: "Active", displayName: "Name", ratePlanId: "Rate code", roomTypeId: "Room type", amountCents: "Amount", priceCents: "Price", stopSell: "Stop selling", minStay: "Minimum stay" };
const field = (k: string) => FIELD[k] ?? k.replace(/Cents$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
/** Which item it was, e.g. the option's name, when that didn't change. */
const itemName = (a: any, b: any) => { for (const k of ["label", "name", "displayName", "code", "roomNumber", "confirmationNumber"]) { const v = a?.[k] ?? b?.[k]; if (typeof v === "string" && v) return v; } return ""; };

function summarize(e: any): string {
  const a = e.after, b = e.before;
  if (!a) return e.ipAddress ? `from ${e.ipAddress}` : "";
  if (Array.isArray(a)) return `${a.length} permissions`;
  if (b && typeof b === "object" && !Array.isArray(b)) {
    const keys = Object.keys(a).filter((k) => !SKIP.includes(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    if (keys.length) {
      const what = itemName(a, b);
      const change = keys.slice(0, 5).map((k) => k === "isActive" && typeof a[k] === "boolean" ? (a[k] ? "turned on" : "turned off") : `${field(k)}: ${fmt(b[k], k)} → ${fmt(a[k], k)}`).join(" · ");
      return what && !keys.some((k) => a[k] === what) ? `${what}: ${change}` : change;
    }
  }
  return Object.entries(a).filter(([k]) => !SKIP.includes(k)).slice(0, 5).map(([k, v]) => `${field(k)}: ${fmt(v, k)}`).join(" · ");
}

const fmt = (v: unknown, k = "") =>
  v === null || v === undefined || v === "" ? "—"
  : typeof v === "boolean" ? (v ? "Yes" : "No")
  : typeof v === "number" && k.endsWith("Cents") ? `$${(v / 100).toFixed(2)}`
  : typeof v === "object" ? JSON.stringify(v) : String(v);
