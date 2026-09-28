/**
 * Administration → Interfaces → Local Devices: stations and the hardware
 * assigned to them, plus the connector settings for keys, signatures, ID
 * scanning and call accounting.
 *
 * "Connected" is never shown for hardware OnePMS can't actually talk to.
 */
import { useCallback, useState, type FormEvent } from "react";
import { History, Plug, Plus } from "lucide-react";
import { api } from "../api";
import { Field, Loading, Sheet, useLoad, useMe, useToast } from "../ui";
import { TestBadge } from "./FrontDesk";
import { IdCamera, liveCameraOk, type Confirmed, type DecodeReply } from "./IdCamera";
import { SmartTable } from "../smartTable";

const SUB = [
  { id: "stations", label: "Stations" },
  { id: "devices", label: "Devices" },
  { id: "keys", label: "Electronic Keys" },
  { id: "signatures", label: "Electronic Signatures" },
  { id: "id-scan", label: "Guest Identification" },
  { id: "calls", label: "Call Accounting" },
];

const STATUS: Record<string, [string, string]> = {
  test: ["Test mode", "orange"], not_verified: ["Not verified", ""], online: ["Online", "green"], offline: ["Offline", "red"], error: ["Error", "red"],
};
const SLOTS: [kind: string, label: string][] = [["payment_terminal", "Payment terminal"], ["id_scanner", "ID scanner"], ["signature_pad", "Signature pad"], ["key_encoder", "Key encoder / lock"], ["printer", "Printer"]];

export function LocalDevices() {
  const [sub, setSub] = useState("stations");
  return (
    <>
      <div className="chips">{SUB.map((s) => <button key={s.id} className={`chip ${s.id === sub ? "active" : ""}`} onClick={() => setSub(s.id)}>{s.label}</button>)}</div>
      {sub === "stations" && <Stations />}
      {sub === "devices" && <DevicesList />}
      {sub === "keys" && <KeysSettings />}
      {sub === "signatures" && <SignatureSettings />}
      {sub === "id-scan" && <IdScanSettings />}
      {sub === "calls" && <CallAccounting />}
    </>
  );
}

function useCatalog() { return useLoad<any>("/device-adapters"); }

function StatusPill({ d }: { d: any }) {
  const [label, tone] = STATUS[d.status] ?? [d.status, ""];
  return d.testMode ? <TestBadge /> : <span className={`pill ${tone}`} title={d.lastError ?? ""}>{label}</span>;
}

// ================================================================ Stations
function Stations() {
  const { can } = useMe();
  const toast = useToast();
  const st = useLoad<any>("/stations");
  const [history, setHistory] = useState<{ stationId?: string; deviceId?: string; title: string } | null>(null);
  const [edit, setEdit] = useState<any | null>(null);
  const [adding, setAdding] = useState(false);
  if (!st.data) return <Loading error={st.error} />;
  const all = [...st.data.stations.flatMap((s: any) => s.devices), ...st.data.unassigned];
  const run = async (method: string, path: string, body: object, ok: string | ((r: any) => string)) => {
    try { const r = await api<any>(method, path, body); toast(typeof ok === "string" ? ok : ok(r), r?.ok === false ? "error" : "ok"); st.reload(); } catch (e: any) { toast(e.message, "error"); }
  };
  return (
    <>
      <div className="info-box">Each front-desk computer picks its station from the top bar. Card payments, ID scans, keys and signatures then use that station's devices. <b>Test mode</b> devices are simulators for practice; testing them never proves real hardware works.</div>
      <div className="station-grid">
        {st.data.stations.map((s: any) => (
          <div key={s.id} className={`panel station-card ${s.isActive ? "" : "row-muted"}`}>
            <div className="panel-head">
              <div><h2>{s.name} <small className="muted">{s.code}</small></h2><span>{s.location ?? ""}</span></div>
              <div className="action-row">
                <button className="btn sm" title="Event history" onClick={() => setHistory({ stationId: s.id, title: s.name })}><History size={14} /></button>
                {can("settings.devices") && <button className="btn sm" onClick={() => setEdit(s)}>Edit</button>}
              </div>
            </div>
            <div className="station-slots">
              {SLOTS.map(([kind, label]) => {
                const d = s.devices.find((x: any) => x.kind === kind && x.isActive);
                return (
                  <div key={kind} className="slot">
                    <span className="slot-k">{label}</span>
                    {d ? <>
                      <b>{d.name}</b>
                      <small className="muted">{d.adapterLabel}{d.manufacturer && d.adapter !== "test" ? ` · ${d.manufacturer} ${d.model ?? ""}` : ""}</small>
                      <span className="slot-status"><StatusPill d={d} />{d.lastCheckedAt && <small className="muted"> checked {new Date(d.lastCheckedAt).toLocaleString()}</small>}</span>
                      {d.lastError && <small className="text-due">{d.lastError}</small>}
                      {can("settings.devices") && <div className="action-row">
                        <button className="btn sm" onClick={() => run("POST", `/devices/${d.id}/test`, {}, (r) => r.message)}><Plug size={14} /> Test</button>
                        <select className="select-sm" value={s.id} onChange={(e) => run("PATCH", `/devices/${d.id}`, { stationId: e.target.value || null }, "Device moved")} aria-label="Reassign">
                          {st.data.stations.map((x: any) => <option key={x.id} value={x.id}>{x.code}</option>)}<option value="">Unassigned</option>
                        </select>
                      </div>}
                    </> : <>
                      <span className="muted">None</span>
                      {can("settings.devices") && all.filter((x: any) => x.kind === kind && x.stationId !== s.id && x.isActive).length > 0 && (
                        <select className="select-sm" value="" onChange={(e) => e.target.value && run("PATCH", `/devices/${e.target.value}`, { stationId: s.id }, "Device assigned")} aria-label="Assign">
                          <option value="">Assign…</option>
                          {all.filter((x: any) => x.kind === kind && x.stationId !== s.id && x.isActive).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}
                        </select>
                      )}
                    </>}
                  </div>
                );
              })}
            </div>
            {can("settings.devices") && s.devices.length < 4 && (
              <div className="panel-body"><button className="btn sm" onClick={() => run("POST", `/stations/${s.id}/test-devices`, {}, (r) => `${r.added} test device(s) added`)}>Add test devices</button></div>
            )}
          </div>
        ))}
      </div>
      {can("settings.devices") && <button className="btn" onClick={() => setAdding(true)}><Plus size={16} /> New station</button>}
      <Sheet open={!!edit || adding} onClose={() => { setEdit(null); setAdding(false); }}>
        {(edit || adding) && <StationForm s={edit} onDone={() => { setEdit(null); setAdding(false); st.reload(); }} />}
      </Sheet>
      <Sheet open={!!history} onClose={() => setHistory(null)} wide>{history && <EventHistory {...history} />}</Sheet>
    </>
  );
}

function StationForm({ s, onDone }: { s: any | null; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ code: s?.code ?? "", name: s?.name ?? "", location: s?.location ?? "", isActive: s?.isActive ?? true });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      if (s) await api("PATCH", `/stations/${s.id}`, { name: f.name, location: f.location || null, isActive: f.isActive });
      else await api("POST", "/stations", { code: f.code, name: f.name, location: f.location || null });
      toast("Station saved"); onDone();
    } catch (err: any) { toast(err.message, "error"); }
  };
  return (
    <form className="sheet-form" onSubmit={submit}>
      <h2>{s ? `Edit ${s.name}` : "New station"}</h2>
      {!s && <Field label="Code" hint="Short, e.g. FD3"><input value={f.code} maxLength={10} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} required /></Field>}
      <Field label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></Field>
      <Field label="Location"><input value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} /></Field>
      {s && <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> In use</label>}
      <button className="btn primary block">Save</button>
    </form>
  );
}

function EventHistory({ stationId, deviceId, title }: { stationId?: string; deviceId?: string; title: string }) {
  const q = new URLSearchParams({ ...(stationId ? { stationId } : {}), ...(deviceId ? { deviceId } : {}), limit: "200" });
  const ev = useLoad<any[]>(`/device-events?${q}`);
  return (
    <div className="sheet-form">
      <h2>History · {title}</h2>
      {!ev.data ? <Loading error={ev.error} /> : !ev.data.length ? <p className="muted">Nothing yet.</p> : (
        <SmartTable id="devices-1"><table className="data-table compact">
          <thead><tr><th>When</th><th>Device</th><th>Event</th><th>Message</th><th>By</th></tr></thead>
          <tbody>{ev.data.map((e) => (
            <tr key={e.id} className={e.ok ? "" : "row-warn"}><td>{new Date(e.createdAt).toLocaleString()}</td><td>{e.device ?? e.station ?? ""}</td><td>{e.event}</td><td className="wrap">{e.message}</td><td>{e.by ?? "System"}</td></tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </div>
  );
}

// ================================================================ Devices
function DevicesList() {
  const { can } = useMe();
  const toast = useToast();
  const st = useLoad<any>("/stations");
  const cat = useCatalog();
  const [edit, setEdit] = useState<any | null>(null);
  const [history, setHistory] = useState<any | null>(null);
  if (!st.data || !cat.data) return <Loading error={st.error ?? cat.error} />;
  const stations = st.data.stations;
  const all = [...stations.flatMap((s: any) => s.devices.map((d: any) => ({ ...d, station: s.name }))), ...st.data.unassigned.map((d: any) => ({ ...d, station: null }))];
  const test = async (d: any) => { try { const r = await api<any>("POST", `/devices/${d.id}/test`, {}); toast(r.message, r.ok ? "ok" : "error"); st.reload(); } catch (e: any) { toast(e.message, "error"); } };
  return (
    <>
      <div className="panel">
        <div className="panel-head"><div><h2>Devices</h2><span>Hardware OnePMS knows about. Vendor connectors show "Needs vendor" until we have their SDK and approval.</span></div>
          {can("settings.devices") && <button className="btn" onClick={() => setEdit({ kind: "id_scanner", adapter: "keyboard", name: "", stationId: null, manufacturer: "", model: "", serialNumber: "", connection: "usb", address: "", isActive: true })}><Plus size={16} /> Add device</button>}</div>
        <SmartTable id="devices-2"><table className="data-table compact">
          <thead><tr><th>Device</th><th>Kind</th><th>Connector</th><th>Make / model</th><th>Station</th><th>Status</th><th>Last error</th><th></th></tr></thead>
          <tbody>{all.map((d: any) => (
            <tr key={d.id} className={d.isActive ? "" : "row-muted"}>
              <td><b>{d.name}</b></td><td>{cat.data.kinds[d.kind]}</td>
              <td>{d.adapterLabel}{d.adapterStatus === "needs_vendor" && <span className="pill">Needs vendor</span>}</td>
              <td>{[d.manufacturer, d.model].filter(Boolean).join(" ")}</td><td>{d.station ?? "—"}</td><td><StatusPill d={d} /></td>
              <td className="wrap text-due">{d.lastError ?? ""}</td>
              <td className="action-row">
                <button className="btn sm" onClick={() => setHistory(d)}><History size={14} /></button>
                {can("settings.devices") && <><button className="btn sm" onClick={() => test(d)}>Test</button><button className="btn sm" onClick={() => setEdit(d)}>Edit</button></>}
              </td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      </div>
      <Sheet open={!!edit} onClose={() => setEdit(null)}>{edit && <DeviceForm d={edit} cat={cat.data} stations={stations} onDone={() => { setEdit(null); st.reload(); }} />}</Sheet>
      <Sheet open={!!history} onClose={() => setHistory(null)} wide>{history && <EventHistory deviceId={history.id} title={history.name} />}</Sheet>
    </>
  );
}

function DeviceForm({ d, cat, stations, onDone }: { d: any; cat: any; stations: any[]; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ ...d, manufacturer: d.manufacturer ?? "", model: d.model ?? "", serialNumber: d.serialNumber ?? "", address: d.address ?? "" });
  const adapters = cat.adapters.filter((a: any) => a.kind === f.kind);
  const chosen = adapters.find((a: any) => a.id === f.adapter);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { kind: f.kind, name: f.name, adapter: f.adapter, stationId: f.stationId || null, manufacturer: f.manufacturer || null, model: f.model || null, serialNumber: f.serialNumber || null, connection: f.connection, address: f.address || null, isActive: f.isActive };
    try { if (d.id) await api("PATCH", `/devices/${d.id}`, body); else await api("POST", "/devices", body); toast("Device saved"); onDone(); } catch (err: any) { toast(err.message, "error"); }
  };
  return (
    <form className="sheet-form" onSubmit={submit}>
      <h2>{d.id ? `Edit ${d.name}` : "Add device"}</h2>
      <Field label="Kind"><select value={f.kind} disabled={!!d.id} onChange={(e) => { const k = e.target.value; setF({ ...f, kind: k, adapter: cat.adapters.find((a: any) => a.kind === k)?.id ?? "test" }); }}>
        {Object.entries(cat.kinds).map(([k, l]) => <option key={k} value={k}>{l as string}</option>)}</select></Field>
      <Field label="Connector"><select value={f.adapter} onChange={set("adapter")}>{adapters.map((a: any) => <option key={a.id} value={a.id}>{a.label}{a.status === "needs_vendor" ? " (needs vendor)" : a.status === "test" ? " (test mode)" : ""}</option>)}</select></Field>
      {chosen && <div className={`info-box ${chosen.status !== "available" ? "warn-box" : ""}`}>{chosen.note}</div>}
      <Field label="Name"><input value={f.name} onChange={set("name")} required placeholder="e.g. FD1 ID scanner" /></Field>
      <Field label="Station"><select value={f.stationId ?? ""} onChange={set("stationId")}><option value="">Unassigned</option>{stations.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
      <Field label="Manufacturer"><input value={f.manufacturer} onChange={set("manufacturer")} /></Field>
      <Field label="Model"><input value={f.model} onChange={set("model")} /></Field>
      <Field label="Serial number"><input value={f.serialNumber} onChange={set("serialNumber")} /></Field>
      <Field label="Connection"><select value={f.connection} onChange={set("connection")}>{["usb", "network", "cloud", "bluetooth", "keyboard"].map((c) => <option key={c}>{c}</option>)}</select></Field>
      <Field label="Address / port / terminal ID" hint="IP address, COM port, or the processor's terminal ID. No passwords here."><input value={f.address} onChange={set("address")} /></Field>
      <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> In use</label>
      <button className="btn primary block">Save</button>
    </form>
  );
}

// ================================================================ Connector settings
function useInterface(kind: string) {
  const { data, reload, error } = useLoad<any>("/interfaces");
  return { cfg: data?.[kind], reload, error };
}

function SaveInterface({ kind, provider, settings, onSaved }: { kind: string; provider?: string; settings: object; onSaved: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  if (!can("settings.devices")) return null;
  return <button className="btn primary" onClick={async () => {
    try { await api("PUT", `/interfaces/${kind}`, { ...(provider ? { provider } : {}), settings }); toast("Saved"); onSaved(); } catch (e: any) { toast(e.message, "error"); }
  }}>Save</button>;
}

function KeysSettings() {
  const { cfg, reload, error } = useInterface("keys");
  const cat = useCatalog();
  const [f, setF] = useState<any>(null);
  if (!cfg || !cat.data) return <Loading error={error ?? cat.error} />;
  const v = f ?? { provider: cfg.provider, ...cfg.settings };
  const p = cat.data.lockProviders.find((x: any) => x.id === v.provider);
  const flag = (k: string, label: string) => <label className="check"><input type="checkbox" checked={!!v[k]} onChange={(e) => setF({ ...v, [k]: e.target.checked })} /> {label}</label>;
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Electronic Keys {cfg.mode === "test" && <TestBadge />}</h2><span>Door-lock system connector. OnePMS doesn't assume your locks can be connected.</span></div>
        <SaveInterface kind="keys" provider={v.provider} settings={{ defaultKeyCount: Number(v.defaultKeyCount), promptOnCheckIn: v.promptOnCheckIn, promptOnRoomMove: v.promptOnRoomMove, promptOnExtension: v.promptOnExtension, cancelOnCheckOut: v.cancelOnCheckOut }} onSaved={() => { setF(null); reload(); }} /></div>
      <div className="form-section">
        <Field label="Lock system">
          <select value={v.provider} onChange={(e) => setF({ ...v, provider: e.target.value })}>
            {cat.data.lockProviders.map((x: any) => <option key={x.id} value={x.id}>{x.label}{x.status === "needs_vendor" ? " (needs vendor interface)" : ""}</option>)}
          </select>
        </Field>
        {p && <div className={`info-box ${p.status === "needs_vendor" ? "warn-box" : ""}`}>{p.note}</div>}
        <div className="form-grid">
          <Field label="Cards per check-in"><input type="number" min={1} max={6} value={v.defaultKeyCount} onChange={(e) => setF({ ...v, defaultKeyCount: e.target.value })} /></Field>
        </div>
        {flag("promptOnCheckIn", "Offer to make keys at check-in")}
        {flag("promptOnRoomMove", "Offer new keys after a room move")}
        {flag("promptOnExtension", "Offer to update keys when the stay is extended")}
        {flag("cancelOnCheckOut", "Cancel keys at check-out")}
        <p className="hint">To connect real locks we need: lock brand, lock model, encoder model, lock software version, and the vendor's PMS interface documentation and license.</p>
      </div>
    </div>
  );
}

function SignatureSettings() {
  const { cfg, reload, error } = useInterface("signatures");
  const [f, setF] = useState<any>(null);
  if (!cfg) return <Loading error={error} />;
  const v = f ?? { provider: cfg.provider, ...cfg.settings };
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Electronic Signatures {v.provider === "test" && <TestBadge />}</h2><span>Registration cards and guest agreements. Edit their wording in Administration → Documents.</span></div>
        <SaveInterface kind="signatures" provider={v.provider} settings={{ requireRegistrationCard: v.requireRegistrationCard, allowPhoneSigning: v.allowPhoneSigning, phoneLinkMinutes: Number(v.phoneLinkMinutes) }} onSaved={() => { setF(null); reload(); }} /></div>
      <div className="form-section">
        <Field label="Signing device"><select value={v.provider} onChange={(e) => setF({ ...v, provider: e.target.value })}>
          <option value="screen">Touch screen or staff tablet</option><option value="test">Test mode (practice)</option>
        </select></Field>
        <div className="info-box">USB signature pads (e.g. Topaz, Wacom, Scriptel) need the pad's model and web SDK before OnePMS can use them. Until then guests sign on a touch screen, tablet or their own phone.</div>
        <label className="check"><input type="checkbox" checked={v.allowPhoneSigning} onChange={(e) => setF({ ...v, allowPhoneSigning: e.target.checked })} /> Allow signing on the guest's phone (secure one-time link)</label>
        <div className="form-grid"><Field label="Phone link expires after (minutes)"><input type="number" min={5} max={60} value={v.phoneLinkMinutes} onChange={(e) => setF({ ...v, phoneLinkMinutes: e.target.value })} /></Field></div>
      </div>
    </div>
  );
}

const DELETE_AFTER: [number, string][] = [[0, "Never"], [30, "30 days"], [60, "60 days"], [90, "90 days"], [180, "180 days"], [365, "1 year"]];

function IdScanSettings() {
  const { cfg, reload, error } = useInterface("id_scan");
  const [f, setF] = useState<any>(null);
  if (!cfg) return <Loading error={error} />;
  const v = f ?? cfg.settings;
  const sw = (k: string, label: string, hint?: string, disabled?: boolean) => (
    <label className="check"><input type="checkbox" checked={!!v[k]} disabled={disabled} onChange={(e) => setF({ ...v, [k]: e.target.checked })} /> {label}{hint && <small className="muted"> · {hint}</small>}</label>
  );
  const keys = ["enabled", "allowPhone", "allowCamera", "allowUsb", "requireIdAtCheckIn", "storeIdImage", "storeFullIdNumber", "maskIdNumber", "phoneFrontPhoto"];
  const body = { ...Object.fromEntries(keys.map((k) => [k, !!v[k]])), keepImagesDays: Number(v.keepImagesDays), minimumAge: Number(v.minimumAge), phoneLinkMinutes: Number(v.phoneLinkMinutes) };
  const days = DELETE_AFTER.some(([d]) => d === Number(v.keepImagesDays)) ? DELETE_AFTER : [...DELETE_AFTER, [Number(v.keepImagesDays), `${v.keepImagesDays} days`] as [number, string]];
  return (
    <>
      <div className="panel">
        <div className="panel-head"><div><h2>Guest Identification</h2><span>How IDs are scanned and what is kept. Staff always review scanned details before they're saved.</span></div>
          <SaveInterface kind="id_scan" settings={body} onSaved={() => { setF(null); reload(); }} /></div>
        <div className="form-section">
          <h3>Scanning</h3>
          <div className="check-list">
            {sw("enabled", "Guest ID scanning", "off = IDs are typed in by hand")}
            {sw("allowPhone", "Allow phone scanner", "staff phone via QR code", !v.enabled)}
            {sw("allowCamera", "Allow workstation camera", "the front desk computer's camera", !v.enabled)}
            {sw("allowUsb", "Allow USB barcode scanner", "PDF417 scanner in keyboard mode", !v.enabled)}
            {sw("requireIdAtCheckIn", "Require an approved ID before check-in")}
          </div>
          <h3>What is kept</h3>
          <div className="check-list">
            {sw("storeIdImage", "Store ID image", "encrypted; only staff with ID access can view")}
            {sw("phoneFrontPhoto", "Phone also photographs the front", "off = the back picture is kept", !v.storeIdImage)}
            {sw("storeFullIdNumber", "Store full ID number", "encrypted; off = only the last 4 digits")}
            {sw("maskIdNumber", "Mask ID number", "shows ••••1234 until someone allowed presses Reveal (recorded)", !v.storeFullIdNumber)}
          </div>
          <div className="form-grid">
            <Field label="Delete ID images after" hint="Checked every hour. Typed details stay."><select value={v.keepImagesDays} disabled={!v.storeIdImage} onChange={(e) => setF({ ...v, keepImagesDays: e.target.value })}>{days.map(([d, l]) => <option key={d} value={d}>{l}</option>)}</select></Field>
            <Field label="Minimum guest age" hint="Younger guests need a manager to accept."><input type="number" min={0} max={30} value={v.minimumAge} onChange={(e) => setF({ ...v, minimumAge: e.target.value })} /></Field>
            <Field label="Phone link expires (min)" hint="How long the QR code link works."><input type="number" min={5} max={60} value={v.phoneLinkMinutes} onChange={(e) => setF({ ...v, phoneLinkMinutes: e.target.value })} /></Field>
          </div>
          <p className="hint">Who can scan and approve, and who can see ID photos and full numbers, is set in Security roles ("Scan guest IDs…" and "See ID images…").</p>
        </div>
      </div>
      <IdScanners settings={cfg.settings} />
    </>
  );
}

const ago = (d: string | null) => {
  if (!d) return "never";
  const m = Math.round((Date.now() - Date.parse(d)) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(d).toLocaleDateString();
};

/** Every way this hotel scans IDs, and a test for each. No guest details are shown here. */
function IdScanners({ settings }: { settings: any }) {
  const st = useLoad<any>("/stations");
  const { can } = useMe();
  const [testing, setTesting] = useState<null | { kind: "usb"; device: any } | { kind: "camera"; facing: "environment" | "user" }>(null);
  if (!st.data) return <Loading error={st.error} />;
  const scanners = [...st.data.stations.flatMap((s: any) => s.devices.map((d: any) => ({ ...d, station: s.name }))), ...st.data.unassigned.map((d: any) => ({ ...d, station: null }))].filter((d: any) => d.kind === "id_scanner");
  const off = (k: string) => !settings.enabled || !settings[k];
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>ID Scanners</h2><span>Scanners are added under Devices. "Last scan" only changes when a real scan arrives; OnePMS can't see keyboard-mode scanners otherwise.</span></div></div>
      <SmartTable id="devices-3"><table className="data-table compact">
        <thead><tr><th>Scanner</th><th>Type</th><th>Station</th><th>Status</th><th></th></tr></thead>
        <tbody>
          {scanners.map((d: any) => (
            <tr key={d.id}>
              <td><b>{d.name}</b></td><td>{d.adapter === "keyboard" ? "USB PDF417" : d.adapterLabel}</td><td>{d.station ?? "—"}</td>
              <td>{off("allowUsb") ? "Turned off" : <>Last scan or test: {ago(d.lastCheckedAt)}</>} {d.adapter === "test" && <TestBadge />}</td>
              <td>{can("settings.devices") && d.adapter === "keyboard" && <button className="btn sm" onClick={() => setTesting({ kind: "usb", device: d })}>Test scanner</button>}</td>
            </tr>
          ))}
          <tr><td><b>Phone scanner</b></td><td>Camera / browser</td><td>Any station</td><td>{off("allowPhone") ? "Turned off" : "Enabled"}</td>
            <td>{can("settings.devices") && !off("allowPhone") && <button className="btn sm" onClick={() => setTesting({ kind: "camera", facing: "environment" })}>Test on this device</button>}</td></tr>
          <tr><td><b>Workstation camera</b></td><td>This computer's camera</td><td>This computer</td><td>{off("allowCamera") ? "Turned off" : liveCameraOk() ? "Ready" : "Needs a secure (https) page"}</td>
            <td>{can("settings.devices") && !off("allowCamera") && liveCameraOk() && <button className="btn sm" onClick={() => setTesting({ kind: "camera", facing: "user" })}>Test camera</button>}</td></tr>
        </tbody>
      </table></SmartTable>
      <Sheet open={testing?.kind === "usb"} onClose={() => setTesting(null)}>{testing?.kind === "usb" && <UsbTest device={testing.device} onDone={() => { setTesting(null); st.reload(); }} />}</Sheet>
      {testing?.kind === "camera" && <CameraTest facing={testing.facing} onClose={() => setTesting(null)} />}
    </div>
  );
}

function Check({ ok, children }: { ok: boolean | null; children: React.ReactNode }) {
  return <li className={ok ? "ok" : ok === false ? "bad" : ""}>{ok ? "✓" : ok === false ? "✗" : "…"} {children}</li>;
}

function UsbTest({ device, onDone }: { device: any; onDone: () => void }) {
  const [raw, setRaw] = useState("");
  const [r, setR] = useState<any>(null);
  const timer = useState<{ t?: number }>({})[0];
  const run = async (text: string) => { try { setR(await api("POST", "/id-scans/test-read", { raw: text, deviceId: device.id })); } catch (e: any) { setR({ error: e.message }); } setRaw(""); };
  return (
    <div className="sheet-form">
      <h2>Test ID scanner</h2>
      <p><b>{device.name}</b>{device.station ? ` · ${device.station}` : ""}</p>
      <p>{r ? "Result:" : "Waiting for scan… Scan the BACK of a driver's license."}</p>
      <textarea className="scan-box" rows={3} autoFocus value={raw} placeholder="Keep this box selected, then scan"
        onChange={(e) => { const v = e.target.value; setRaw(v); window.clearTimeout(timer.t); timer.t = window.setTimeout(() => v.trim() && run(v), 400); }}
        onKeyDown={(e) => { if (e.key === "Enter") e.stopPropagation(); }} />
      {r && !r.error && (
        <ul className="checklist">
          <Check ok={true}>Scanner sent text</Check>
          <Check ok={r.aamvaHeader}>AAMVA license barcode detected</Check>
          <Check ok={r.ok}>Guest data parsed ({r.fieldsRead} fields){r.docType ? ` · ${r.docType}${r.jurisdiction ? `, ${r.jurisdiction}` : ""}` : ""}</Check>
        </ul>
      )}
      {r?.error && <div className="form-error">{r.error}</div>}
      {r && <p className={r.ok ? "scan-ok" : "hint"}>{r.ok ? "✓ Scanner working correctly." : "That wasn't a license barcode. Scan the back of a driver's license or ID card."}</p>}
      <p className="hint">No guest details are shown or saved by this test.</p>
      <div className="action-row"><button className="btn" onClick={onDone}>Done</button></div>
    </div>
  );
}

const PREP: Record<string, string> = { ORIGINAL: "None needed", SHARPEN: "Sharpen", STRETCH_150: "1.5× stretch + sharpen", STRETCH_125: "1.25× stretch + sharpen", PHONE_READER: "Read by the device's own barcode reader" };

function CameraTest({ facing, onClose }: { facing: "environment" | "user"; onClose: () => void }) {
  const [camera, setCamera] = useState<string | null>(null);
  const [r, setR] = useState<Confirmed | null>(null);
  const decode = useCallback((body: { imageDataUrl?: string; raw?: string }) => api<DecodeReply>("POST", "/id-scans/decode", { ...body, test: true }), []);
  const onConfirmed = useCallback((c: Confirmed) => setR(c), []);
  if (!r) return <IdCamera kind="barcode" facing={facing} title="Test ID scanner · show the back of any license" decode={decode} onConfirmed={onConfirmed} onCamera={setCamera} onCancel={onClose} />;
  const x = r.reply;
  return (
    <Sheet open onClose={onClose}>
      <div className="sheet-form">
        <h2>Test ID scanner</h2>
        <dl className="id-facts">
          <dt>Camera</dt><dd>{camera ?? "—"}</dd>
          <dt>Orientation</dt><dd>{x.orientation === "VERTICAL" ? "Vertical" : x.orientation === "HORIZONTAL" ? "Horizontal" : "—"}</dd>
          <dt>Rotation correction</dt><dd>{x.rotation != null ? `${x.rotation}°` : "—"}</dd>
          <dt>Preprocessing</dt><dd>{PREP[x.preprocessing ?? ""] ?? x.preprocessing ?? "—"}</dd>
          <dt>Time</dt><dd>{r.info.ms != null ? `${(r.info.ms / 1000).toFixed(1)} s, ${r.info.frames} frames, read ${r.info.confirmedReads}×` : "—"}</dd>
        </dl>
        <ul className="checklist">
          <Check ok={true}>Card detected</Check>
          <Check ok={true}>Barcode: PDF417</Check>
          <Check ok={!!x.found}>AAMVA parsed ({x.fieldsRead ?? 0} fields){x.docType ? ` · ${x.docType}${x.jurisdiction ? `, ${x.jurisdiction}` : ""}` : ""}</Check>
        </ul>
        <p className="scan-ok">✓ Scanner working</p>
        <p className="hint">No guest details are shown or saved by this test.</p>
        <div className="action-row"><button className="btn" onClick={() => setR(null)}>Test again</button><button className="btn" onClick={onClose}>Done</button></div>
      </div>
    </Sheet>
  );
}

function CallAccounting() {
  return (
    <div className="panel">
      <div className="panel-head"><div><h2>Call Accounting</h2><span className="pill">Not connected</span></div></div>
      <div className="form-section">
        <p>No call accounting connector exists yet, so no phone calls are posted to folios.</p>
        <p className="hint">To build one we need the phone system's make and model, how it sends call records (SMDR/CDR over serial or network), a sample of the record format, and your call rates.</p>
      </div>
    </div>
  );
}
