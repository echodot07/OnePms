import { useState } from "react";
import { Loading, PageHead, useLoad } from "../ui";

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
  "import.uploaded": "Jonas file uploaded",
  "import.committed": "Jonas data imported",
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
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead>
          <tbody>{rows.map((e) => (
            <tr key={e.seq} className={e.action === "auth.login_failed" ? "row-warn" : ""}>
              <td style={{ whiteSpace: "nowrap" }}>{new Date(e.createdAt).toLocaleString()}</td>
              <td>{e.actor ?? (e.action === "auth.login_failed" ? e.subjectId : "System")}</td>
              <td><b>{LABELS[e.action] ?? e.action}</b></td>
              <td className="details">{summarize(e)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      </div>
    </>
  );
}

function summarize(e: any): string {
  const a = e.after, b = e.before;
  if (!a) return e.ipAddress ? `from ${e.ipAddress}` : "";
  if (Array.isArray(a)) return `${a.length} permissions`;
  if (b && typeof b === "object" && !Array.isArray(b)) {
    const keys = Object.keys(a).filter((k) => !["id", "updatedAt", "createdAt", "propertyId"].includes(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    if (keys.length) return keys.slice(0, 5).map((k) => `${k}: ${fmt(b[k])} → ${fmt(a[k])}`).join(" · ");
  }
  return Object.entries(a).filter(([k]) => !["id", "propertyId", "createdBy", "createdAt"].includes(k)).slice(0, 5).map(([k, v]) => `${k}: ${fmt(v)}`).join(" · ");
}

const fmt = (v: unknown) => (v === null || v === undefined ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v));
