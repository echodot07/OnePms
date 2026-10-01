import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { BadgeDollarSign, ChartColumn, ConciergeBell, Plus, Settings as SettingsIcon, ShieldCheck, Sparkles, Trash2, Wallet } from "lucide-react";
import { api } from "../api";
import { Field, Loading, PageHead, Sheet, Switch, useDialog, useLoad, useMe, useToast } from "../ui";
import { ListsTab, RatesTab } from "./SettingsRates";
import { MfaSetup } from "./Mfa";
import { EmailTab } from "./SettingsEmail";
import { LocalDevices } from "./Devices";
import { Templates } from "./Templates";
import { ShrPage } from "./SettingsShr";
import { BillingTab } from "./Billing";
import { WebsiteTab } from "./SettingsWebsite";
import { Shift4Page } from "./SettingsShift4";
import { AccountingOptionsTab, CreditCardTab, DefaultsTab, DepartmentCodesTab, HousekeepingAdminTab, LoyaltyTab, NightAuditSettingsTab } from "./AdminExtra";
import { SmartTable } from "../smartTable";

type Tab = { id: string; label: string; perm?: string; group: string; note?: string };

/** Administration, grouped like the classic PMS administration menu. */
const TABS: Tab[] = [
  { id: "hotel", label: "Hotel information", perm: "settings.property", group: "Property" },
  { id: "defaults", label: "Default settings", perm: "settings.property", group: "Property" },
  { id: "night-audit", label: "Night audit settings", perm: "settings.property", group: "Property" },
  { id: "housekeeping", label: "Housekeeping", perm: "settings.property", group: "Property" },
  { id: "website", label: "Website & booking engine", perm: "settings.property", group: "Property", note: "Your hotel's public page, photos, and direct online booking" },
  { id: "room-types", label: "Room types", perm: "settings.rooms", group: "Rooms & rates" },
  { id: "rooms", label: "Rooms", perm: "settings.rooms", group: "Rooms & rates" },
  { id: "room-lists", label: "Room classes & features", perm: "settings.property", group: "Rooms & rates" },
  { id: "rates", label: "Rates", perm: "rate.edit", group: "Rooms & rates" },
  { id: "lists", label: "Reservation lists", perm: "settings.property", group: "Rooms & rates" },
  { id: "cards", label: "Credit card settings", perm: "settings.property", group: "Money & taxes" },
  { id: "taxes", label: "Tax codes", perm: "settings.tax", group: "Money & taxes" },
  { id: "departments", label: "Department codes", perm: "settings.property", group: "Money & taxes" },
  { id: "accounting", label: "Taxes, shift close & fiscal", perm: "settings.property", group: "Money & taxes" },
  { id: "staff", label: "Users", perm: "settings.users", group: "Staff & security" },
  { id: "roles", label: "Security roles", perm: "settings.users", group: "Staff & security" },
  { id: "email", label: "Email configuration", perm: "settings.property", group: "Guest messages & documents" },
  { id: "messages", label: "Message templates", perm: "document.templates", group: "Guest messages & documents" },
  { id: "documents", label: "Documents & signatures", perm: "document.templates", group: "Guest messages & documents" },
  { id: "shr", label: "SHR Windsurfer (HTNG)", perm: "integration.view", group: "Connections", note: "Connection, mappings, activity, errors, mock test center and certification" },
  { id: "shift4", label: "Shift4 (card payments)", perm: "shift4.view", group: "Connections", note: "Connection, devices, payments, activity, errors, test center and certification" },
  { id: "loyalty", label: "Loyalty & ARC partners", perm: "settings.property", group: "Connections" },
  { id: "devices", label: "Local devices", perm: "settings.devices", group: "Connections", note: "Stations, devices, keys, signatures, ID scanning, call accounting" },
  { id: "billing", label: "OnePMS subscription", perm: "settings.property", group: "Your account", note: "Paid through, how to pay (cash, Cash App, Venmo, Zelle) and renewals" },
  { id: "account", label: "My account", group: "Your account" },
];

const RESERVATION_LISTS = ["source", "market", "vip", "hold_type", "payment_type", "phone_type", "id_type", "cancel_reason", "denial_reason", "group_booking_method",
  "ooo_reason", "guarantee_policy", "cancel_policy", "opt_out_reason", "waitlist_priority", "estimated_arrival"];

export function Settings({ tab }: { tab: string | undefined }) {
  const { can } = useMe();
  const tabs = TABS.filter((t) => !t.perm || can(t.perm));
  // Old links to "CRS & message log" open the SHR page.
  const active = tabs.find((t) => t.id === (tab === "crs" ? "shr" : tab)) ?? tabs[0]!;
  const groups = [...new Set(tabs.map((t) => t.group))];
  return (
    <>
      <PageHead eyebrow={`Administration · ${active.group}`} title={active.label} sub={active.note ?? "Every change is saved to the database and recorded in Change History."} />
      <div className="admin-layout">
        <nav className="panel admin-nav" aria-label="Administration">
          {groups.map((g) => (
            <div key={g}>
              <div className="admin-group">{g}</div>
              {tabs.filter((t) => t.group === g).map((t) => <a key={t.id} href={`#/settings/${t.id}`} className={t.id === active.id ? "active" : ""}>{t.label}</a>)}
            </div>
          ))}
        </nav>
        <div className="admin-main">
          {active.id === "hotel" && <HotelTab />}
          {active.id === "defaults" && <DefaultsTab />}
          {active.id === "cards" && <CreditCardTab />}
          {active.id === "night-audit" && <NightAuditSettingsTab />}
          {active.id === "documents" && <Templates />}
          {active.id === "messages" && <Templates />}
          {active.id === "rates" && <RatesTab />}
          {active.id === "lists" && <ListsTab only={RESERVATION_LISTS} />}
          {active.id === "room-lists" && <ListsTab only={["room_class", "room_feature"]} note="Describe rooms for staff." />}
          {active.id === "email" && <EmailTab />}
          {active.id === "shr" && <ShrPage />}
          {active.id === "shift4" && <Shift4Page />}
          {active.id === "loyalty" && <LoyaltyTab />}
          {active.id === "devices" && <LocalDevices />}
          {active.id === "taxes" && <TaxesTab />}
          {active.id === "departments" && <DepartmentCodesTab />}
          {active.id === "accounting" && <AccountingOptionsTab />}
          {active.id === "housekeeping" && <HousekeepingAdminTab />}
          {active.id === "room-types" && <RoomTypesTab />}
          {active.id === "rooms" && <RoomsTab />}
          {active.id === "staff" && <StaffTab />}
          {active.id === "roles" && <RolesTab />}
          {active.id === "billing" && <BillingTab />}
          {active.id === "website" && <WebsiteTab />}
          {active.id === "account" && <AccountTab />}
        </div>
      </div>
    </>
  );
}

/** Shared save helper: shows a toast and returns true on success. */
function useSave() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const save = async (method: string, path: string, body: unknown, ok: string) => {
    setBusy(true);
    try {
      await api(method, path, body);
      toast(ok);
      return true;
    } catch (e: any) {
      toast(e.message, "error");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { save, busy };
}

function Panel({ title, sub, children, actions }: { title: string; sub?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="panel" style={{ marginBottom: 18 }}>
      <div className="panel-head"><div><h2>{title}</h2>{sub && <span>{sub}</span>}</div>{actions}</div>
      {children}
    </div>
  );
}

// ================================================================ Hotel
function HotelTab() {
  const { data, error, reload } = useLoad<any>("/property");
  const [f, setF] = useState<any>(null);
  const { save, busy } = useSave();
  const { reload: reloadMe } = useMe();
  useEffect(() => { if (data) setF({ ...data, depositDollars: (data.securityDepositCents / 100).toFixed(2) }); }, [data]);
  if (!f) return <Loading error={error} />;

  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = Math.round(Number(f.depositDollars) * 100);
    if (!Number.isFinite(cents) || cents < 0) return;
    const ok = await save("PATCH", "/property", {
      name: f.name, timezone: f.timezone, addressLine1: f.addressLine1 || null, city: f.city || null, region: f.region || null,
      postalCode: f.postalCode || null, checkInTime: f.checkInTime, checkOutTime: f.checkOutTime, nightAuditTime: f.nightAuditTime,
      mfaRequired: f.mfaRequired, idleSignOutMinutes: Number(f.idleSignOutMinutes), autoCloseEnabled: f.autoCloseEnabled, autoNoShow: f.autoNoShow, stayoverServiceDays: Number(f.stayoverServiceDays), overbookingEnabled: f.overbookingEnabled, defaultOverbookLimit: f.overbookingEnabled ? Number(f.defaultOverbookLimit) : 0,
      securityDepositCents: cents, depositReturnPolicy: f.depositReturnPolicy, shrHotelCode: f.shrHotelCode || null,
    }, "Hotel settings saved");
    if (ok) { reload(); reloadMe(); }
  };

  return (
    <form onSubmit={submit}>
      <Panel title="Property" sub={`Code ${f.code} · SHR chain ${f.shrChainCode ?? "—"}`}>
        <div className="form-section"><div className="form-grid">
          <Field label="Hotel name" wide><input value={f.name} onChange={set("name")} required /></Field>
          <Field label="Time zone"><input value={f.timezone} onChange={set("timezone")} required /></Field>
          <Field label="SHR hotel code"><input value={f.shrHotelCode ?? ""} onChange={set("shrHotelCode")} placeholder="From SHR" /></Field>
          <Field label="Address" wide><input value={f.addressLine1 ?? ""} onChange={set("addressLine1")} /></Field>
          <Field label="City"><input value={f.city ?? ""} onChange={set("city")} /></Field>
          <Field label="State"><input value={f.region ?? ""} onChange={set("region")} /></Field>
          <Field label="ZIP"><input value={f.postalCode ?? ""} onChange={set("postalCode")} /></Field>
        </div></div>
      </Panel>

      <Panel title="Times">
        <div className="form-section"><div className="form-grid">
          <Field label="Check-in"><input type="time" value={f.checkInTime} onChange={set("checkInTime")} required /></Field>
          <Field label="Check-out"><input type="time" value={f.checkOutTime} onChange={set("checkOutTime")} required /></Field>
          <Field label="Night audit runs at"><input type="time" value={f.nightAuditTime} onChange={set("nightAuditTime")} required /></Field>
          <Field label="Stayover cleaning (nights)" hint="7 = clean every 7th night"><input type="number" min={1} max={30} value={f.stayoverServiceDays} onChange={set("stayoverServiceDays")} required /></Field>
        </div></div>
      </Panel>

      <Panel title="Overbooking" sub="Off = the system never sells more rooms than you have.">
        <div className="form-section">
          <div className="switch-row">
            <Switch label="Overbooking" on={f.overbookingEnabled} onChange={(v) => setF({ ...f, overbookingEnabled: v, defaultOverbookLimit: v ? Math.max(1, Number(f.defaultOverbookLimit)) : 0 })} />
            <div><b>{f.overbookingEnabled ? "On" : "Off"}</b><small>{f.overbookingEnabled ? "Staff may sell extra rooms up to the limit below." : "Recommended."}</small></div>
          </div>
          {f.overbookingEnabled && (
            <div className="form-grid" style={{ marginTop: 14 }}>
              <Field label="Extra rooms allowed per night"><input type="number" min={1} max={20} value={f.defaultOverbookLimit} onChange={set("defaultOverbookLimit")} /></Field>
            </div>
          )}
        </div>
      </Panel>

      <Panel title="Automatic close day" sub={`Runs at ${f.nightAuditTime} hotel time (${f.timezone}). If something blocks it, managers get an alert and it tries again every 15 minutes.`}>
        <div className="form-section">
          <div className="switch-row">
            <Switch label="Automatic close day" on={f.autoCloseEnabled} onChange={(v) => setF({ ...f, autoCloseEnabled: v })} />
            <div><b>Close the day automatically {f.autoCloseEnabled ? "(on)" : "(off)"}</b><small>Off = someone presses Close day on the Night Audit page.</small></div>
          </div>
          <div className="switch-row" style={{ marginTop: 12 }}>
            <Switch label="Automatic no-show" on={f.autoNoShow} onChange={(v) => setF({ ...f, autoNoShow: v })} />
            <div><b>Mark arrivals that never came as no-show {f.autoNoShow ? "(on)" : "(off)"}</b><small>Only during the automatic run. No-shows aren't charged.</small></div>
          </div>
        </div>
      </Panel>

      <Panel title="Sign-in security">
        <div className="form-section">
          <div className="switch-row">
            <Switch label="Require two-factor" on={f.mfaRequired} onChange={(v) => setF({ ...f, mfaRequired: v })} />
            <div><b>Require two-factor sign-in for all staff {f.mfaRequired ? "(on)" : "(off)"}</b>
              <small>Staff without it must set it up at their next sign-in. Turn yours on first in My account.</small></div>
          </div>
          <div className="form-grid" style={{ marginTop: 14 }}>
            <Field label="Sign out after no activity" hint="Minutes without typing or clicking before a computer is signed out. 0 = off (everyone is still signed out after 12 hours).">
              <select value={String(f.idleSignOutMinutes)} onChange={set("idleSignOutMinutes")}>
                {[0, 15, 30, 60, 120, 240, 480, 720].map((m) => <option key={m} value={m}>{m === 0 ? "Off" : m < 60 ? `${m} minutes` : `${m / 60} hour${m === 60 ? "" : "s"}`}</option>)}
                {![0, 15, 30, 60, 120, 240, 480, 720].includes(Number(f.idleSignOutMinutes)) && <option value={f.idleSignOutMinutes}>{f.idleSignOutMinutes} minutes</option>}
              </select>
            </Field>
          </div>
        </div>
      </Panel>

      <Panel title="Security deposit">
        <div className="form-section"><div className="form-grid">
          <Field label="Amount (USD)"><input type="number" min={0} step="0.01" value={f.depositDollars} onChange={set("depositDollars")} required /></Field>
          <Field label="Returned">
            <select value={f.depositReturnPolicy} onChange={set("depositReturnPolicy")}>
              <option value="after_checkout">After checkout</option>
              <option value="after_inspection">After room inspection</option>
              <option value="manual">Manually by a manager</option>
            </select>
          </Field>
        </div></div>
      </Panel>

      <div className="save-bar"><button className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save hotel settings"}</button></div>
    </form>
  );
}

// ================================================================ Taxes
interface TaxRule {
  id: string; code: string; name: string; ratePercent: string; effectiveFrom: string; effectiveTo: string | null;
  exemptAfterNights: number | null; exemptionRetroactive: boolean;
}

function TaxesTab() {
  const { data, error, reload } = useLoad<TaxRule[]>("/tax-rules");
  const [editing, setEditing] = useState<{ mode: "version" | "new"; base?: TaxRule } | null>(null);
  if (!data) return <Loading error={error} />;

  const today = new Date().toISOString().slice(0, 10);
  const codes = [...new Set(data.map((t) => t.code))];
  const currentOf = (code: string) => data.filter((t) => t.code === code).find((t) => t.effectiveFrom <= today && (!t.effectiveTo || t.effectiveTo >= today));
  const total = codes.reduce((sum, c) => sum + Number(currentOf(c)?.ratePercent ?? 0), 0);

  return (
    <>
      <Panel title={`Room taxes · ${total.toFixed(3)}% total today`} sub="To change a rate, add a new version with a start date. Stays before that date keep the old rate."
        actions={<button className="btn" onClick={() => setEditing({ mode: "new" })}><Plus size={16} /> New tax</button>}>
        <SmartTable id="settings-1"><table className="data-table">
          <thead><tr><th>Code</th><th>Name</th><th>Rate</th><th>Long stay</th><th>From</th><th>To</th><th></th></tr></thead>
          <tbody>
            {codes.map((code) => data.filter((t) => t.code === code).map((t, i) => {
              const cur = currentOf(code)?.id === t.id;
              return (
                <tr key={t.id} className={cur ? "" : "row-muted"}>
                  <td>{i === 0 ? <b>{t.code}</b> : ""}</td>
                  <td>{t.name} {cur && <span className="pill green">Current</span>}{t.effectiveFrom > today && <span className="pill orange">Upcoming</span>}</td>
                  <td>{Number(t.ratePercent).toFixed(3).replace(/\.?0+$/, "")}%</td>
                  <td>{t.exemptAfterNights ? `Tax-free from night ${t.exemptAfterNights + 1}${t.exemptionRetroactive ? ", refund 1–" + t.exemptAfterNights : ""}` : "—"}</td>
                  <td>{t.effectiveFrom}</td>
                  <td>{!t.effectiveTo || t.effectiveTo >= "2100-01-01" ? "No end" : t.effectiveTo}</td>
                  <td>{i === 0 && <button className="btn sm" onClick={() => setEditing({ mode: "version", base: t })}>Change</button>}</td>
                </tr>
              );
            }))}
          </tbody>
        </table></SmartTable>
      </Panel>
      <Sheet open={!!editing} onClose={() => setEditing(null)}>
        {editing && <TaxForm {...editing} onDone={() => { setEditing(null); reload(); }} />}
      </Sheet>
    </>
  );
}

function TaxForm({ mode, base, onDone }: { mode: "version" | "new"; base?: TaxRule; onDone: () => void }) {
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const [f, setF] = useState({
    code: "", name: base?.name ?? "", ratePercent: base ? String(Number(base.ratePercent)) : "",
    effectiveFrom: tomorrow, longStay: base ? base.exemptAfterNights != null : true,
    exemptAfterNights: String(base?.exemptAfterNights ?? 30), exemptionRetroactive: base?.exemptionRetroactive ?? false, endTax: false,
  });
  const { save, busy } = useSave();
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = {
      name: f.name, ratePercent: Number(f.ratePercent), effectiveFrom: f.effectiveFrom,
      exemptAfterNights: f.longStay ? Number(f.exemptAfterNights) : null, exemptionRetroactive: f.longStay && f.exemptionRetroactive,
    };
    const ok = mode === "new"
      ? await save("POST", "/tax-rules", { ...body, code: f.code }, `Tax ${f.code} added`)
      : await save("POST", `/tax-rules/${encodeURIComponent(base!.code)}/versions`, { ...body, endTax: f.endTax }, f.endTax ? `Tax ${base!.code} ends ${f.effectiveFrom}` : `Tax ${base!.code} changes on ${f.effectiveFrom}`);
    if (ok) onDone();
  };

  return (
    <form onSubmit={submit} className="sheet-form">
      <h2>{mode === "new" ? "New tax" : `Change tax ${base!.code}`}</h2>
      <p className="muted">{mode === "new" ? "Adds a tax on room charges from the start date." : "The current rate stays for stays before the start date."}</p>
      {mode === "new" && <Field label="Tax code"><input value={f.code} onChange={set("code")} required placeholder="e.g. 24700" /></Field>}
      {mode === "version" && (
        <label className="check"><input type="checkbox" checked={f.endTax} onChange={(e) => setF({ ...f, endTax: e.target.checked })} /> Stop charging this tax from the start date</label>
      )}
      {!f.endTax && <>
        <Field label="Name"><input value={f.name} onChange={set("name")} required /></Field>
        <Field label="Rate (%)"><input type="number" step="0.001" min={0} max={100} value={f.ratePercent} onChange={set("ratePercent")} required /></Field>
      </>}
      <Field label={f.endTax ? "Last day charged is the day before" : "Starts on"}><input type="date" value={f.effectiveFrom} onChange={set("effectiveFrom")} required /></Field>
      {!f.endTax && <>
        <label className="check"><input type="checkbox" checked={f.longStay} onChange={(e) => setF({ ...f, longStay: e.target.checked })} /> Long-stay exemption</label>
        {f.longStay && <>
          <Field label="Taxed for the first … nights" hint={`Tax-free from night ${Number(f.exemptAfterNights) + 1}.`}>
            <input type="number" min={1} max={365} value={f.exemptAfterNights} onChange={set("exemptAfterNights")} required />
          </Field>
          <label className="check"><input type="checkbox" checked={f.exemptionRetroactive} onChange={(e) => setF({ ...f, exemptionRetroactive: e.target.checked })} /> Also refund tax on the first nights</label>
        </>}
      </>}
      <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    </form>
  );
}

// ================================================================ Room types
function RoomTypesTab() {
  const { data, error, reload } = useLoad<any[]>("/room-types");
  const [edit, setEdit] = useState<any | null>(null);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <Panel title="Room types" sub="Codes must match the SHR room mapping."
        actions={<button className="btn" onClick={() => setEdit({ code: "", name: "", maxOccupancy: 2, isAccessible: false, sortOrder: data.length + 1, isActive: true })}><Plus size={16} /> New room type</button>}>
        <SmartTable id="settings-2"><table className="data-table">
          <thead><tr><th>Code</th><th>Name</th><th>Rooms</th><th>Max guests</th><th>Accessible</th><th>Status</th><th></th></tr></thead>
          <tbody>{data.map((t) => (
            <tr key={t.id} className={t.isActive ? "" : "row-muted"}>
              <td><b>{t.code}</b></td><td>{t.name}</td><td>{t.roomCount}</td><td>{t.maxOccupancy}</td>
              <td>{t.isAccessible ? "Yes" : "—"}</td><td>{t.isActive ? <span className="pill green">Active</span> : <span className="pill">Inactive</span>}</td>
              <td><button className="btn sm" onClick={() => setEdit(t)}>Edit</button></td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </Panel>
      <Sheet open={!!edit} onClose={() => setEdit(null)}>{edit && <RoomTypeForm t={edit} onDone={() => { setEdit(null); reload(); }} />}</Sheet>
    </>
  );
}

function RoomTypeForm({ t, onDone }: { t: any; onDone: () => void }) {
  const [f, setF] = useState({ ...t });
  const { save, busy } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { code: f.code, name: f.name, maxOccupancy: Number(f.maxOccupancy), isAccessible: f.isAccessible, sortOrder: Number(f.sortOrder), isActive: f.isActive };
    if (await save(t.id ? "PATCH" : "POST", t.id ? `/room-types/${t.id}` : "/room-types", body, `Room type ${f.code} saved`)) onDone();
  };
  return (
    <form onSubmit={submit} className="sheet-form">
      <h2>{t.id ? `Edit ${t.code}` : "New room type"}</h2>
      <Field label="Code" hint={t.id ? "Changing a code breaks the SHR mapping until SHR is updated too." : undefined}><input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} required /></Field>
      <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></Field>
      <Field label="Max guests"><input type="number" min={1} max={12} value={f.maxOccupancy} onChange={(e) => setF({ ...f, maxOccupancy: e.target.value })} /></Field>
      <Field label="Display order"><input type="number" min={0} value={f.sortOrder} onChange={(e) => setF({ ...f, sortOrder: e.target.value })} /></Field>
      <label className="check"><input type="checkbox" checked={f.isAccessible} onChange={(e) => setF({ ...f, isAccessible: e.target.checked })} /> Accessible (ADA)</label>
      <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active</label>
      <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    </form>
  );
}

// ================================================================ Rooms
function RoomsTab() {
  const rooms = useLoad<any[]>("/rooms");
  const types = useLoad<any[]>("/room-types");
  const [edit, setEdit] = useState<any | null>(null);
  const [newType, setNewType] = useState(false);
  const [block, setBlock] = useState<any | null>(null);
  const [q, setQ] = useState("");
  const [bulk, setBulk] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkType, setBulkType] = useState("");
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  if (!rooms.data || !types.data) return <Loading error={rooms.error ?? types.error} />;
  const canEdit = can("settings.rooms");
  /** Change the type of one or more rooms. Rooms with bookings or blocks are refused and listed. */
  const setType = async (list: any[], roomTypeId: string) => {
    const todo = list.filter((r) => r.roomTypeId !== roomTypeId);
    if (!todo.length) return;
    setBusyIds(new Set(todo.map((r) => r.id)));
    const failed: string[] = [];
    for (const r of todo) {
      try { await api("PATCH", `/rooms/${r.id}`, { roomTypeId }); } catch (e: any) { failed.push(todo.length === 1 ? e.message : r.number); }
    }
    setBusyIds(new Set());
    const code = types.data!.find((t) => t.id === roomTypeId)?.code;
    const done = todo.length - failed.length;
    if (done) toast(todo.length === 1 ? `Room ${todo[0].number} is now ${code}` : `${done} room${done === 1 ? "" : "s"} changed to ${code}`);
    if (failed.length) toast(todo.length === 1 ? failed[0]! : `Not changed (bookings or blocks): ${failed.join(", ")}. Move them first.`, "error");
    setPicked(new Set()); setBulkType(""); rooms.reload(); types.reload();
  };
  const remove = async (r: any) => {
    if (!(await dialog.confirm({
      title: `Remove room ${r.number} for good?`,
      message: `Room ${r.number} leaves your rooms list, the rack and what you can sell (the CRS is updated). Past stays and reports still show it. You can add the same number again later. To take it out for a short time, use Block instead.`,
      ok: "Remove room", danger: true,
    }))) return;
    try { await api("DELETE", `/rooms/${r.id}`); toast(`Room ${r.number} removed`); setPicked(new Set()); rooms.reload(); types.reload(); }
    catch (e: any) { toast(e.message, "error"); }
  };
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const unblock = async (r: any) => {
    if (!(await dialog.confirm({ title: `Unblock room ${r.number}?`, message: "It can be sold again from today. The change is sent to the CRS.", ok: "Unblock" }))) return;
    try { await api("PATCH", `/rooms/${r.id}/status`, { serviceStatus: "in_service", reason: "Unblocked in Settings" }); toast(`Room ${r.number} unblocked`); rooms.reload(); }
    catch (e: any) { toast(e.message, "error"); }
  };
  const list = rooms.data.filter((r) => !q || r.number.includes(q) || r.roomTypeCode.toLowerCase().includes(q.toLowerCase()));
  return (
    <>
      <Panel title={`${rooms.data.filter((r) => r.isActive).length} active rooms`}
        actions={<div style={{ display: "flex", gap: 8 }}>
          <input className="search-sm" placeholder="Find room or type" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn" onClick={() => setNewType(true)}><Plus size={16} /> New room type</button>
          <button className="btn" onClick={() => setEdit({ number: "", roomTypeId: types.data![0]?.id, floor: null, notes: "", isActive: true })}><Plus size={16} /> New room</button>
          {canEdit && <button className="btn primary" disabled={!types.data.length} onClick={() => setBulk(true)}><Plus size={16} /> Add rooms (range)</button>}
        </div>}>
        {canEdit && picked.size > 0 && (
          <div className="bulk-bar">
            <b>{picked.size} selected</b>
            <select className="select-sm" value={bulkType} onChange={(e) => setBulkType(e.target.value)} aria-label="New room type">
              <option value="">Change type to…</option>
              {types.data.filter((t) => t.isActive).map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}
            </select>
            <button className="btn sm primary" disabled={!bulkType || busyIds.size > 0} onClick={() => setType(rooms.data!.filter((r) => picked.has(r.id)), bulkType)}>Apply</button>
            <button className="btn sm" onClick={() => setPicked(new Set())}>Clear</button>
          </div>
        )}
        <SmartTable id="settings-rooms" searchable={false}><table className="data-table compact rooms-table">
          <thead><tr>
            {canEdit && <th style={{ width: 36 }}><input type="checkbox" aria-label="Select all shown" checked={list.length > 0 && list.every((r) => picked.has(r.id))} onChange={(e) => setPicked(e.target.checked ? new Set(list.map((r) => r.id)) : new Set())} /></th>}
            <th>Room</th><th>Type</th><th>Floor</th><th>Notes</th><th>Status</th><th>Availability</th><th className="num">Actions</th>
          </tr></thead>
          <tbody>{list.map((r) => (
            <tr key={r.id} className={r.isActive ? "" : "row-muted"}>
              {canEdit && <td><input type="checkbox" aria-label={`Select room ${r.number}`} checked={picked.has(r.id)} onChange={() => toggle(r.id)} /></td>}
              <td><b>{r.number}</b></td>
              <td>{canEdit ? (
                <select className="select-sm" value={r.roomTypeId} disabled={busyIds.has(r.id)} aria-label={`Room ${r.number} type`} onChange={(e) => setType([r], e.target.value)}>
                  {types.data!.filter((t) => t.isActive || t.id === r.roomTypeId).map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}
                </select>
              ) : <>{r.roomTypeCode} <small className="muted">{r.roomTypeName}</small></>}</td>
              <td>{r.floor ?? "—"}</td><td>{r.notes ?? ""}</td>
              <td>{r.isActive ? <span className="pill green">Active</span> : <span className="pill">Removed</span>}</td>
              <td>{r.serviceStatus === "out_of_order" ? <span className="pill red">Blocked</span> : <span className="pill green">Open</span>}</td>
              <td className="num"><div className="row-actions">
                {can("room.block") && r.isActive && (r.serviceStatus === "out_of_order"
                  ? <button className="btn sm" onClick={() => unblock(r)}>Unblock</button>
                  : <button className="btn sm" onClick={() => setBlock(r)}>Block</button>)}
                <button className="btn sm" onClick={() => setEdit(r)}>Edit</button>
                {canEdit && <button className="btn sm danger-ghost" onClick={() => remove(r)} aria-label={`Remove room ${r.number}`} title="Remove for good"><Trash2 size={14} /></button>}
              </div></td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </Panel>
      <Sheet open={!!edit} onClose={() => setEdit(null)}>
        {edit && <RoomForm r={edit} types={types.data} onDone={() => { setEdit(null); rooms.reload(); types.reload(); }} />}
      </Sheet>
      <Sheet open={bulk} onClose={() => setBulk(false)}>
        {bulk && <BulkRoomsForm types={types.data.filter((t) => t.isActive)} onDone={() => { setBulk(false); rooms.reload(); types.reload(); }} />}
      </Sheet>
      <Sheet open={newType} onClose={() => setNewType(false)}>
        {newType && <RoomTypeForm t={{ code: "", name: "", maxOccupancy: 2, isAccessible: false, sortOrder: types.data.length + 1, isActive: true }} onDone={() => { setNewType(false); types.reload(); }} />}
      </Sheet>
      <Sheet open={!!block} onClose={() => setBlock(null)}>
        {block && <BlockForm room={block} onDone={() => { setBlock(null); rooms.reload(); }} />}
      </Sheet>
    </>
  );
}

function BulkRoomsForm({ types, onDone }: { types: any[]; onDone: () => void }) {
  const [f, setF] = useState({ from: "", to: "", prefix: "", roomTypeId: types[0]?.id ?? "", floor: "auto" });
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const a = Number(f.from), b = Number(f.to);
  const ok = /^\d+$/.test(f.from) && /^\d+$/.test(f.to) && b >= a;
  const count = ok ? b - a + 1 : 0;
  const pad = (n: number) => `${f.prefix}${String(n).padStart(f.from.length, "0")}`;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ created: string[]; skipped: string[] }>("POST", "/rooms/bulk", {
        from: f.from, to: f.to, prefix: f.prefix, roomTypeId: f.roomTypeId,
        floor: f.floor === "auto" ? "auto" : f.floor === "" ? null : Number(f.floor),
      });
      toast(`${r.created.length} room${r.created.length === 1 ? "" : "s"} added${r.skipped.length ? `. Already there, skipped: ${r.skipped.join(", ")}` : ""}`);
      onDone();
    } catch (err: any) { toast(err.message, "error"); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="sheet-form">
      <h2>Add rooms</h2>
      <p className="muted">Add a run of rooms at once, e.g. 101 to 124. Rooms that already exist are skipped. Change a room's type in the list afterwards.</p>
      <div className="shr-grid">
        <Field label="First room"><input inputMode="numeric" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value.replace(/\D/g, "") })} placeholder="101" required autoFocus /></Field>
        <Field label="Last room"><input inputMode="numeric" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value.replace(/\D/g, "") })} placeholder="124" required /></Field>
      </div>
      <Field label="Room type" hint="Used for all of them. Change single rooms in the list later.">
        <select value={f.roomTypeId} onChange={(e) => setF({ ...f, roomTypeId: e.target.value })} required>
          {types.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}
        </select>
      </Field>
      <div className="shr-grid">
        <Field label="Floor">
          <select value={f.floor === "auto" ? "auto" : "set"} onChange={(e) => setF({ ...f, floor: e.target.value === "auto" ? "auto" : "" })}>
            <option value="auto">From room number (101 = 1)</option><option value="set">Same for all / none</option>
          </select>
        </Field>
        {f.floor === "auto" ? <div /> : <Field label="Floor number"><input type="number" value={f.floor} onChange={(e) => setF({ ...f, floor: e.target.value })} placeholder="None" /></Field>}
      </div>
      <Field label="Letter in front (optional)" hint="e.g. A makes A101, A102…"><input value={f.prefix} maxLength={4} onChange={(e) => setF({ ...f, prefix: e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "") })} placeholder="None" /></Field>
      <div className="info-box">
        {!f.from || !f.to ? "Type the first and last room number." : !ok ? "The last room must be the same as or after the first." : count > 500 ? "Add at most 500 rooms at a time."
          : <><b>{count} room{count === 1 ? "" : "s"}:</b> {count <= 6 ? Array.from({ length: count }, (_, i) => pad(a + i)).join(", ") : `${pad(a)}, ${pad(a + 1)}, ${pad(a + 2)} … ${pad(b)}`}</>}
      </div>
      <button className="btn primary block" disabled={busy || !ok || count > 500 || !f.roomTypeId}>{busy ? "Adding…" : `Add ${count || ""} room${count === 1 ? "" : "s"}`}</button>
    </form>
  );
}

function RoomForm({ r, types, onDone }: { r: any; types: any[]; onDone: () => void }) {
  const [f, setF] = useState({ ...r, floor: r.floor ?? "" });
  const { save, busy } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { number: f.number, roomTypeId: f.roomTypeId, floor: f.floor === "" ? null : Number(f.floor), notes: f.notes || null, isActive: f.isActive };
    if (await save(r.id ? "PATCH" : "POST", r.id ? `/rooms/${r.id}` : "/rooms", body, `Room ${f.number} saved`)) onDone();
  };
  return (
    <form onSubmit={submit} className="sheet-form">
      <h2>{r.id ? `Edit room ${r.number}` : "New room"}</h2>
      <Field label="Room number"><input value={f.number} onChange={(e) => setF({ ...f, number: e.target.value })} required /></Field>
      <Field label="Room type">
        <select value={f.roomTypeId} onChange={(e) => setF({ ...f, roomTypeId: e.target.value })}>
          {types.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}
        </select>
      </Field>
      <Field label="Floor"><input type="number" value={f.floor} onChange={(e) => setF({ ...f, floor: e.target.value })} /></Field>
      <Field label="Notes"><input value={f.notes ?? ""} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
      <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active (uncheck to remove from the rack and inventory)</label>
      <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    </form>
  );
}

// ================================================================ Staff
function StaffTab() {
  const users = useLoad<any[]>("/users");
  const roles = useLoad<any[]>("/roles");
  const { me } = useMe();
  const [edit, setEdit] = useState<any | null>(null);
  if (!users.data || !roles.data) return <Loading error={users.error ?? roles.error} />;
  return (
    <>
      <Panel title="Staff accounts" actions={<button className="btn" onClick={() => setEdit({ email: "", displayName: "", roleId: roles.data!.find((r) => r.name === "Front Desk")?.id ?? roles.data![0]?.id, password: "" })}><Plus size={16} /> Add staff</button>}>
        <SmartTable id="settings-4"><table className="data-table">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Two-factor</th><th>Last sign-in</th><th>Status</th><th></th></tr></thead>
          <tbody>{users.data.map((u) => (
            <tr key={u.id} className={u.isActive ? "" : "row-muted"}>
              <td><b>{u.displayName}</b>{u.id === me.user.id && <span className="pill" style={{ marginLeft: 6 }}>You</span>}</td>
              <td>{u.email}</td><td>{u.roleName}</td>
              <td>{u.mfaEnabled ? <span className="pill green">On</span> : <span className="pill orange">Off</span>}</td>
              <td>{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : "Never"}</td>
              <td>{u.isActive ? <span className="pill green">Active</span> : <span className="pill red">Deactivated</span>}</td>
              <td><button className="btn sm" onClick={() => setEdit({ ...u, password: "" })}>Edit</button></td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </Panel>
      <Sheet open={!!edit} onClose={() => setEdit(null)}>
        {edit && <StaffForm u={edit} roles={roles.data} self={edit.id === me.user.id} onDone={() => { setEdit(null); users.reload(); }} />}
      </Sheet>
    </>
  );
}

function StaffForm({ u, roles, self, onDone }: { u: any; roles: any[]; self: boolean; onDone: () => void }) {
  const [f, setF] = useState({ ...u });
  const { save, busy } = useSave();
  const dialog = useDialog();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let ok;
    if (u.id) {
      const body: any = { displayName: f.displayName };
      if (!self) { body.roleId = f.roleId; body.isActive = f.isActive; }
      if (f.password) body.password = f.password;
      ok = await save("PATCH", `/users/${u.id}`, body, `${f.displayName} saved`);
    } else {
      ok = await save("POST", "/users", { email: f.email, displayName: f.displayName, roleId: f.roleId, password: f.password }, `${f.displayName} added`);
    }
    if (ok) onDone();
  };
  return (
    <form onSubmit={submit} className="sheet-form">
      <h2>{u.id ? `Edit ${u.displayName}` : "Add staff member"}</h2>
      <Field label="Name"><input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} required /></Field>
      <Field label="Email"><input type="email" value={f.email} disabled={!!u.id} onChange={(e) => setF({ ...f, email: e.target.value })} required /></Field>
      <Field label="Role">
        <select value={f.roleId} disabled={self} onChange={(e) => setF({ ...f, roleId: e.target.value })}>
          {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      </Field>
      <Field label={u.id ? "New password (leave blank to keep)" : "Temporary password"} hint="At least 12 characters. Give it to them privately.">
        <input type="password" autoComplete="new-password" value={f.password} minLength={12} required={!u.id} onChange={(e) => setF({ ...f, password: e.target.value })} />
      </Field>
      {u.id && !self && <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active (uncheck to block sign-in immediately)</label>}
      {u.id && !self && u.mfaEnabled && (
        <button type="button" className="btn danger" disabled={busy} onClick={async () => {
          if (await dialog.confirm({ title: `Reset two-factor for ${u.displayName}?`, message: "Use this if they lost their phone. They'll set it up again at their next sign-in.", ok: "Reset two-factor", danger: true })
            && await save("PATCH", `/users/${u.id}`, { resetMfa: true }, "Two-factor reset")) onDone();
        }}>Reset two-factor (lost phone)</button>
      )}
      <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    </form>
  );
}

// ================================================================ Roles
function RolesTab() {
  const roles = useLoad<any[]>("/roles");
  const perms = useLoad<any[]>("/permissions");
  const [roleId, setRoleId] = useState<string | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [newName, setNewName] = useState("");
  const { save, busy } = useSave();

  const role = roles.data?.find((r) => r.id === roleId) ?? roles.data?.find((r) => r.name === "Front Desk") ?? roles.data?.[0];
  useEffect(() => { if (role) setSel(new Set(role.permissions)); }, [role?.id, roles.data]);
  if (!roles.data || !perms.data || !role) return <Loading error={roles.error ?? perms.error} />;

  const groups = perms.data.reduce<Record<string, any[]>>((g, p) => { (g[p.code.split(".")[0]] ??= []).push(p); return g; }, {});
  const dirty = [...sel].sort().join() !== [...role.permissions].sort().join();

  return (
    <div className="roles-layout">
      <Panel title="Roles">
        <div className="role-list">
          {roles.data.map((r) => (
            <button key={r.id} className={r.id === role.id ? "active" : ""} onClick={() => setRoleId(r.id)}>
              {r.name}<small>{r.locked ? "All permissions" : `${r.permissions.length} permissions`}</small>
            </button>
          ))}
        </div>
        <form className="panel-body" style={{ display: "flex", gap: 8 }} onSubmit={async (e) => {
          e.preventDefault();
          if (await save("POST", "/roles", { name: newName }, `Role ${newName} added`)) { setNewName(""); roles.reload(); }
        }}>
          <input className="search-sm" placeholder="New role name" value={newName} onChange={(e) => setNewName(e.target.value)} required />
          <button className="btn sm" disabled={busy}>Add</button>
        </form>
      </Panel>
      <Panel title={role.name} sub={role.locked ? "The Owner role always has every permission, so you can never be locked out." : "Tick what this role may do. \"Manager OK\" = a manager approves each time it's used."}
        actions={!role.locked && <button className="btn primary" disabled={!dirty || busy} onClick={async () => {
          if (await save("PUT", `/roles/${role.id}/permissions`, { codes: [...sel] }, `${role.name} permissions saved`)) roles.reload();
        }}>Save</button>}>
        <div className="perm-grid">
          {permCategories(groups).map((c) => {
            const on = c.list.filter((p) => role.locked || sel.has(p.code)).length;
            const setAll = (yes: boolean) => { const n = new Set(sel); c.list.forEach((p) => (yes ? n.add(p.code) : n.delete(p.code))); setSel(n); };
            return (
              <section key={c.key} className={`perm-card tone-${c.tone}`}>
                <header>
                  <span className="perm-ico"><c.ico size={18} strokeWidth={1.9} /></span>
                  <div><h4>{c.label}</h4><small>{on} of {c.list.length} allowed</small></div>
                  {!role.locked && <span className="perm-all"><button type="button" onClick={() => setAll(true)}>All</button><button type="button" onClick={() => setAll(false)}>None</button></span>}
                </header>
                <div className="perm-items">
                  {c.list.map((p) => (
                    <label key={p.code} className={`perm-item ${role.locked || sel.has(p.code) ? "on" : ""}`}>
                      <input type="checkbox" disabled={role.locked} checked={role.locked || sel.has(p.code)}
                        onChange={(e) => { const n = new Set(sel); e.target.checked ? n.add(p.code) : n.delete(p.code); setSel(n); }} />
                      <span>{p.description}</span>
                      {p.requiresApproval && <span className="perm-flag" title="Needs a manager to approve each time it's used">Manager OK</span>}
                    </label>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      </Panel>
    </div>
  );
}

/** Permissions grouped the way a hotel thinks about them. */
const PERM_CATEGORIES = [
  { key: "front", label: "Front desk", ico: ConciergeBell, tone: "blue", prefixes: ["dashboard", "reservation", "guest", "room", "key", "document"] },
  { key: "money", label: "Payments & cash", ico: Wallet, tone: "green", prefixes: ["folio", "payment", "cash", "discount", "settlement"] },
  { key: "rates", label: "Rates & channels", ico: BadgeDollarSign, tone: "purple", prefixes: ["rate", "channel", "integration"] },
  { key: "ops", label: "Housekeeping & night audit", ico: Sparkles, tone: "orange", prefixes: ["housekeeping", "maintenance", "night_audit"] },
  { key: "records", label: "Reports & records", ico: ChartColumn, tone: "teal", prefixes: ["report", "audit_log", "data"] },
  { key: "admin", label: "Administration", ico: SettingsIcon, tone: "slate", prefixes: ["settings", "user", "role"] },
] as const;
function permCategories(groups: Record<string, any[]>) {
  const used = new Set<string>();
  const out = PERM_CATEGORIES.map((c) => ({ ...c, list: c.prefixes.flatMap((p) => { used.add(p); return groups[p] ?? []; }) as any[] }));
  const rest = Object.entries(groups).filter(([g]) => !used.has(g)).flatMap(([, l]) => l);
  if (rest.length) out.push({ key: "other", label: "Other", ico: ShieldCheck, tone: "slate", prefixes: [], list: rest } as any);
  return out.filter((c) => c.list.length);
}

// ================================================================ Account
/** Where this person is signed in now; sign out everywhere else (lost phone, shared PC). */
function DevicesPanel() {
  const { data, error, reload } = useLoad<any[]>("/auth/sessions");
  const { save, busy } = useSave();
  const dialog = useDialog();
  const device = (ua: string | null) => {
    if (!ua) return "Unknown device";
    const os = /iPhone|iPad/.test(ua) ? "iPhone / iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Device";
    const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
    return `${br} on ${os}`;
  };
  const when = (d: string | null) => (d ? new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—");
  const others = (data ?? []).filter((x) => !x.current).length;
  return (
    <Panel title="Signed-in devices" sub="Every computer or phone signed in to your account right now."
      actions={<button className="btn sm" disabled={busy || !others} onClick={async () => {
        if (await dialog.confirm({ title: "Sign out other devices?", message: `${others} other device${others === 1 ? "" : "s"} will be signed out. This one stays signed in.`, ok: "Sign them out", danger: true })) {
          if (await save("POST", "/auth/sessions/sign-out-others", {}, "Other devices signed out")) reload();
        }
      }}>Sign out all other devices</button>}>
      {!data ? <Loading error={error} /> : (
        <table className="data-table compact">
          <thead><tr><th>Device</th><th>Address</th><th>Signed in</th><th>Last used</th></tr></thead>
          <tbody>{data.map((x) => (
            <tr key={x.id}><td>{device(x.userAgent)} {x.current && <span className="pill green">This device</span>}</td><td>{x.ipAddress ?? "—"}</td><td>{when(x.createdAt)}</td><td>{when(x.lastSeenAt)}</td></tr>
          ))}</tbody>
        </table>
      )}
    </Panel>
  );
}

function AccountTab() {
  const [f, setF] = useState({ current: "", next: "", confirm: "" });
  const [err, setErr] = useState<string | null>(null);
  const { save, busy } = useSave();
  const { me, reload } = useMe();
  const [mfaPw, setMfaPw] = useState("");
  return (
    <>
    <Panel title="Two-factor sign-in" sub={me.mfaEnabled ? `On · ${me.recoveryCodesLeft} backup codes left` : "Off. Strongly recommended for anyone who handles money or settings."}
      actions={<span className={`pill ${me.mfaEnabled ? "green" : "orange"}`}>{me.mfaEnabled ? "On" : "Off"}</span>}>
      <div className="form-section">
        {!me.mfaEnabled ? <MfaSetup onDone={reload} /> : (
          <div className="sheet-form">
            {me.recoveryCodesLeft <= 3 && <div className="form-error">Only {me.recoveryCodesLeft} backup codes left. Turn two-factor off and on again to get new ones.</div>}
            {me.property.mfaRequired ? <p className="muted">The hotel requires two-factor sign-in, so it can't be turned off. If you lose your phone, use a backup code or ask the owner to reset it.</p> : (
              <form className="with-btn" style={{ maxWidth: 420 }} onSubmit={async (e) => {
                e.preventDefault();
                if (await save("POST", "/auth/mfa/disable", { password: mfaPw }, "Two-factor sign-in turned off")) { setMfaPw(""); reload(); }
              }}>
                <input type="password" placeholder="Your password" value={mfaPw} onChange={(e) => setMfaPw(e.target.value)} required autoComplete="current-password" />
                <button className="btn danger" disabled={busy}>Turn off</button>
              </form>
            )}
          </div>
        )}
      </div>
    </Panel>
    <Panel title="Change my password">
      <form className="form-section" onSubmit={async (e) => {
        e.preventDefault();
        if (f.next !== f.confirm) return setErr("New passwords don't match.");
        setErr(null);
        if (await save("POST", "/auth/password", { current: f.current, next: f.next }, "Password changed")) setF({ current: "", next: "", confirm: "" });
      }}>
        <div className="form-grid">
          <Field label="Current password"><input type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required /></Field>
          <Field label="New password" hint="At least 12 characters."><input type="password" autoComplete="new-password" minLength={12} value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required /></Field>
          <Field label="Confirm new password"><input type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} required /></Field>
        </div>
        {err && <div className="form-error" style={{ marginTop: 12 }}>{err}</div>}
        <div style={{ marginTop: 14 }}><button className="btn primary" disabled={busy}>Change password</button></div>
      </form>
    </Panel>
    <DevicesPanel />
    </>
  );
}

/** Block a room (out of order): it can't be sold until the date given; the CRS gets the change. */
function BlockForm({ room, onDone }: { room: any; onDone: () => void }) {
  const { me } = useMe();
  const toast = useToast();
  const tomorrow = new Date(Date.parse(me.businessDate + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
  const [until, setUntil] = useState(tomorrow);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try { await api("PATCH", `/rooms/${room.id}/status`, { serviceStatus: "out_of_order", reason, until }); toast(`Room ${room.number} blocked until ${until}`); onDone(); }
    catch (err: any) { toast(err.message, "error"); }
    finally { setBusy(false); }
  };
  return (
    <form className="sheet-form" onSubmit={submit}>
      <h2>Block room {room.number}</h2>
      <p className="muted">The room can't be sold or checked into from today until the date below. Availability is updated and sent to the CRS.</p>
      <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} placeholder="e.g. water leak, renovation" /></Field>
      <Field label="Available again on"><input type="date" value={until} min={tomorrow} onChange={(e) => setUntil(e.target.value)} required /></Field>
      <button className="btn danger block" disabled={busy}>{busy ? "Blocking…" : "Block room"}</button>
    </form>
  );
}
