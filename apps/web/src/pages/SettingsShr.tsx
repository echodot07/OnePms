/**
 * Administration → Integrations → SHR Windsurfer (Generic HTNG):
 * Connection, Mappings, Activity, Errors, Test Center, Certification.
 */
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { CheckCircle2, Copy, FileCode, Play, Plug, Plus, RefreshCcw, RotateCcw, ShieldCheck, Trash2, TriangleAlert, XCircle } from "lucide-react";
import { api } from "../api";
import { Field, Loading, Sheet, Switch, useDialog, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const TABS = [
  { id: "connection", label: "Connection" },
  { id: "mappings", label: "Mappings" },
  { id: "activity", label: "Activity" },
  { id: "errors", label: "Errors" },
  { id: "test", label: "Test Center" },
  { id: "certification", label: "Certification" },
] as const;

const ENV_TEXT: Record<string, string> = {
  disabled: "Nothing is sent or accepted. Changes wait in the outbox.",
  mock: "Fake SHR inside OnePMS only. Nothing leaves OnePMS.",
  shadow: "SHR messages are checked and mapped, but nothing is saved or sent. Your current PMS stays live.",
  uat: "SHR's test (UAT) environment. Production hosts are blocked.",
  production: "Live with SHR. Switched on only with Activate production.",
};
const envPill = (env: string) => <span className={`pill ${env === "production" ? "green" : env === "uat" ? "blue" : env === "mock" || env === "shadow" ? "orange" : ""}`}>{env.toUpperCase()}</span>;
const when = (v: string | null | undefined) => (v ? new Date(v).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }) : "—");
const STATUS: Record<string, [string, string]> = {
  queued: ["Pending", ""], processing: ["Processing", "blue"], succeeded: ["Success", "green"], failed_retrying: ["Retry scheduled", "orange"],
  dead_letter: ["Failed", "red"], ignored_duplicate: ["Duplicate", ""], received: ["Received", ""],
};
const statusPill = (st: string) => <span className={`pill ${STATUS[st]?.[1] ?? ""}`}>{STATUS[st]?.[0] ?? st}</span>;

function Panel({ title, sub, children, actions }: { title: string; sub?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="panel" style={{ marginBottom: 18 }}>
      <div className="panel-head"><div><h2>{title}</h2>{sub && <span>{sub}</span>}</div>{actions}</div>
      {children}
    </div>
  );
}

function useRun() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async <T,>(key: string, f: () => Promise<T>, ok?: string | ((r: T) => string)) => {
    setBusy(key);
    try { const r = await f(); if (ok) toast(typeof ok === "function" ? ok(r) : ok); return r; } catch (e: any) { toast(e.message, "error"); return null; } finally { setBusy(null); }
  };
  return { busy, run };
}

export function ShrPage() {
  const [sub, setSub] = useState(() => window.location.hash.split("/")[3] ?? "connection");
  useEffect(() => {
    const h = () => setSub(window.location.hash.split("/")[3] ?? "connection");
    window.addEventListener("hashchange", h);
    return () => window.removeEventListener("hashchange", h);
  }, []);
  const tab = TABS.find((t) => t.id === sub)?.id ?? "connection";
  const info = useLoad<any>("/integrations/shr");
  return (
    <>
      <div className="info-box" style={{ marginBottom: 14 }}>
        <b>SHR Windsurfer · Generic HTNG</b> {info.data && <>{envPill(info.data.connection.environment)} {!info.data.connection.enabled && <span className="pill">Off</span>}</>}{" "}
        OnePMS → SHR → Expedia, Booking.com and the brand site. <b>Your current PMS stays connected to SHR</b> until SHR approves the cutover; nothing here changes your current PMS / SHR production setup.
      </div>
      <nav className="subnav" aria-label="SHR">
        {TABS.map((t) => <a key={t.id} className={`subnav-link ${tab === t.id ? "active" : ""}`} href={`#/settings/shr/${t.id}`}>{t.label}</a>)}
      </nav>
      {tab === "connection" && <ConnectionTab info={info} />}
      {tab === "mappings" && <MappingsTab />}
      {tab === "activity" && <ActivityTab />}
      {tab === "errors" && <ErrorsTab />}
      {tab === "test" && <TestCenterTab />}
      {tab === "certification" && <CertificationTab />}
    </>
  );
}

// ================================================================ Connection
function ConnectionTab({ info }: { info: ReturnType<typeof useLoad<any>> }) {
  const { data, error, reload } = info;
  const [f, setF] = useState<any>(null);
  const { busy, run } = useRun();
  const dialog = useDialog();
  const [test, setTest] = useState<any>(null);
  const toast = useToast();
  useEffect(() => {
    if (data) {
      const c = data.connection;
      setF({ ...c, endpoint: c.endpoint ?? "", username: c.username ?? "", inboundUsername: c.inboundUsername ?? "", chainCode: c.chainCode ?? "", remotePropertyId: c.remotePropertyId ?? "", hotelCode: c.hotelCode ?? "", allowedIpsText: (c.allowedIps ?? []).join(", "), password: "", inboundPassword: "" });
    }
  }, [data]);
  if (!f || !data) return <Loading error={error} />;
  const can = data.can;
  const h = data.health;
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const prod = data.connection.environment === "production";
  const real = f.enabled && (f.environment === "uat" || f.environment === "production");

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (f.environment !== data.connection.environment && data.connection.environment === "production") {
      if (!(await dialog.confirm({ title: "Take SHR out of production?", message: "OnePMS stops being the live interface with SHR. Make sure your previous PMS (or the old interface) is live again first.", ok: "Leave production", danger: true }))) return;
    }
    const r = await run("save", () => api("PUT", "/integrations/shr", {
      enabled: f.enabled, environment: f.environment, hotelCode: f.hotelCode, chainCode: f.chainCode || null, remotePropertyId: f.remotePropertyId || null,
      username: f.username || null, endpoint: f.endpoint || null, inboundUsername: f.inboundUsername || null, authMode: f.authMode, timeoutMs: Number(f.timeoutMs),
      allowedIps: String(f.allowedIpsText).split(/[\s,;]+/).map((x: string) => x.trim()).filter(Boolean),
      ...(f.password ? { password: f.password } : {}), ...(f.inboundPassword ? { inboundPassword: f.inboundPassword } : {}),
    }), "SHR settings saved");
    if (r) reload();
  };

  return (
    <>
      <Panel title="Status" sub={h.label} actions={<button className="btn" disabled={busy === "test" || !can.configure} onClick={async () => setTest(await run("test", () => api("POST", "/integrations/shr/test-connection")))}><Plug size={16} /> Test Connection</button>}>
        <div className="kpis" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", padding: "0 18px 18px" }}>
          {[
            ["Status", data.connection.enabled ? `${data.connection.environment.toUpperCase()} · ${h.label}` : "Off"],
            ["Last successful connection", when(h.lastSuccessAt)], ["Last reservation received", when(h.lastReservationAt)], ["Last ARI push", when(h.lastAriAt)],
            ["Average response", h.avgResponseMs == null ? "—" : `${h.avgResponseMs} ms`], ["Waiting to send", String(h.backlog)],
            ["Open errors", String(h.openErrors)], ["Failed in a row", String(h.consecutiveFailures)], ["Auth failures (24 h)", String(h.authFailures24h)], ["Endpoint", h.endpointHealth],
          ].map(([k, v]) => <div className="kpi" key={k}><div className="label">{k}</div><div style={{ fontWeight: 600 }}>{v}</div></div>)}
        </div>
        {data.connection.lastError && <div className="warn-box" style={{ margin: "0 18px 12px" }}><b>Last error</b> ({when(data.connection.lastErrorAt)}): {data.connection.lastError}</div>}
        {h.warnings.map((w: any) => <div key={w.key} className={w.severity === "critical" ? "form-error" : "warn-box"} style={{ margin: "0 18px 8px" }}><TriangleAlert size={14} /> {w.text}</div>)}
        {test && <div className={test.ok ? "info-box" : "form-error"} style={{ margin: "0 18px 16px" }}>{test.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />} {test.message}</div>}
      </Panel>

      <form className="panel" style={{ marginBottom: 18 }} onSubmit={save}>
        <div className="panel-head"><div><h2>Generic HTNG connection</h2><span>Passwords are encrypted and never shown again after saving.</span></div></div>
        <div className="form-section">
          <h3>Interface</h3>
          <div className="shr-switch">
            <Switch on={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} disabled={!can.configure || prod} label="Integration enabled" />
            <div><b>{f.enabled ? "Integration on" : "Integration off"}</b><small className="muted">{f.enabled ? "OnePMS exchanges messages in the environment below." : "Nothing is sent or accepted."}</small></div>
          </div>
          <div className="shr-grid">
            <Field label="Environment" hint={ENV_TEXT[f.environment]}>
              <select value={f.environment} onChange={set("environment")} disabled={!can.configure || (prod && !can.owner)}>
                {data.environments.map((e: string) => <option key={e} value={e} disabled={e === "production" && !prod}>{e.toUpperCase()}{e === "production" && !prod ? " (use Activate production)" : ""}</option>)}
              </select>
            </Field>
            <Field label="Hotel code"><input value={f.hotelCode} onChange={set("hotelCode")} required disabled={!can.configure} /></Field>
            <Field label="Chain code"><input value={f.chainCode} onChange={set("chainCode")} disabled={!can.configure} placeholder="MSICI" /></Field>
            <Field label="SHR property ID" hint="Only if SHR uses an ID different from the hotel code."><input value={f.remotePropertyId} onChange={set("remotePropertyId")} disabled={!can.configure} /></Field>
          </div>
        </div>

        <div className="form-section">
          <h3>OnePMS → SHR <span>rates, availability and restrictions we send</span></h3>
          <div className="shr-grid">
            <Field label="Endpoint" problem={real && !f.endpoint ? `Required for ${f.environment.toUpperCase()}. SHR gives you this address; nothing is sent until it's here.` : null} hint={f.environment === "mock" ? `Not used in MOCK: messages go to ${data.mockEndpoint}` : "https:// address from SHR (UAT or production)."} wide>
              <input value={f.endpoint} onChange={set("endpoint")} disabled={!can.configure || (prod && !can.owner)} placeholder="https://" />
            </Field>
            <Field label="Username"><input value={f.username} onChange={set("username")} disabled={!can.configure} autoComplete="off" /></Field>
            <Field label="Password" hint={data.connection.passwordSaved ? "Saved. Type only to replace it." : "Not saved yet."}>
              <input type="password" value={f.password} onChange={set("password")} disabled={!can.credentials} autoComplete="new-password" placeholder={data.connection.passwordSaved ? "••••••••" : ""} />
            </Field>
            <Field label="Authentication" hint="Confirm with SHR which one they use.">
              <select value={f.authMode} onChange={set("authMode")} disabled={!can.configure}>
                <option value="wsse_text">WS-Security username + password</option>
                <option value="wsse_digest">WS-Security password digest</option>
                <option value="basic">HTTP Basic</option>
              </select>
            </Field>
            <Field label="Timeout (seconds)" hint="How long to wait for SHR before retrying.">
              <input type="number" min={1} max={120} step={1} value={Math.round(Number(f.timeoutMs) / 1000)} onChange={(e) => setF({ ...f, timeoutMs: Number(e.target.value) * 1000 })} disabled={!can.configure} />
            </Field>
          </div>
        </div>

        <div className="form-section">
          <h3>SHR → OnePMS <span>reservations SHR sends us</span></h3>
          <div className="shr-grid">
            <Field label="Inbound endpoint" hint="Give this address to SHR." wide>
              <div className="with-btn">
                <input value={data.inboundEndpoint} readOnly onFocus={(e) => e.target.select()} />
                <button type="button" className="btn" onClick={() => { navigator.clipboard?.writeText(data.inboundEndpoint).then(() => toast("Address copied"), () => toast("Couldn't copy; select the address and copy it", "error")); }}><Copy size={16} /> Copy</button>
              </div>
            </Field>
            <Field label="Inbound username" problem={real && /mock/i.test(f.inboundUsername ?? "") ? "This is the mock-test login. Pick a real username and a new password, then give both to SHR." : null} hint="What SHR signs in with."><input value={f.inboundUsername} onChange={set("inboundUsername")} disabled={!can.configure} autoComplete="off" /></Field>
            <Field label="Inbound password" hint={data.connection.inboundPasswordSaved ? "Saved. Type only to replace it." : "Not saved yet."}>
              <input type="password" value={f.inboundPassword} onChange={set("inboundPassword")} disabled={!can.credentials} autoComplete="new-password" placeholder={data.connection.inboundPasswordSaved ? "••••••••" : ""} />
            </Field>
            <Field label="Allowed SHR IP addresses" problem={real && privateIps(f.allowedIpsText).length ? `${privateIps(f.allowedIpsText).join(", ")} is a local network address, so SHR could never match it and every SHR message would be refused. Leave this empty until SHR tells you their IP addresses.` : null} hint="Optional. Empty = any address (username and password are still required)." wide>
              <input value={f.allowedIpsText} onChange={set("allowedIpsText")} disabled={!can.configure} placeholder="203.0.113.10, 203.0.113.11" />
            </Field>
          </div>
        </div>
        <div className="action-row shr-actions">
          <button className="btn primary" disabled={!can.configure || busy === "save"}>Save</button>
          <button type="button" className="btn" disabled={!can.configure || busy === "queue"} onClick={() => run("queue", () => api<any>("POST", "/integrations/shr/queue/process"), (r) => `${r.results.length} message(s) processed`).then(() => reload())}><Play size={16} /> Send waiting updates now</button>
          <button type="button" className="btn" disabled={!can.configure || busy === "resync" || f.environment === "disabled"} onClick={async () => {
            if (await dialog.confirm({ title: "Queue a full ARI resync?", message: "Inventory, prices and restrictions for the next 365 days are queued for SHR and sent in the background.", ok: "Queue resync" })) run("resync", () => api("POST", "/integrations/shr/resync"), "Full resync queued");
          }}><RefreshCcw size={16} /> Full ARI resync</button>
        </div>
      </form>

      {can.owner && !prod && !data.connection.productionActivatedAt && (
        <Panel title="Start over" sub="Reset the SHR setup for fresh testing. Real reservations, rates, room types and your current PMS are never touched.">
          <div className="form-section">
            <ul className="plain-list" style={{ marginTop: 0 }}>
              <li>Settings back to defaults (interface off), passwords removed</li>
              <li>All SHR mappings, errors, test results and the certification checklist deleted</li>
              <li>Mock test reservations removed</li>
              <li>Rate and availability changes waiting for SHR are closed (use Full ARI resync once SHR is connected)</li>
              <li>The Activity log starts again from now (older messages stay in the database as history)</li>
            </ul>
            <div className="action-row" style={{ marginTop: 12 }}>
              <button type="button" className="btn danger" disabled={busy === "reset"} onClick={async () => {
                const typed = await dialog.ask({ title: "Reset SHR setup?", message: "Settings, mappings, errors, tests and certification go back to a fresh start. This can't be undone.", input: { label: "Type RESET SHR to confirm", placeholder: "RESET SHR" }, ok: "Reset SHR setup", danger: true });
                if (typed == null) return;
                const r = await run("reset", () => api<any>("POST", "/integrations/shr/reset", { confirm: typed }));
                if (r) { toast(`SHR reset: ${r.mappingsDeleted} mapping(s), ${r.errorsDeleted} error(s), ${r.testResultsDeleted} test result(s) and ${r.mockReservationsRemoved} mock reservation(s) cleared`); reload(); }
              }}><RotateCcw size={16} /> Reset SHR setup</button>
            </div>
          </div>
        </Panel>
      )}
    </>
  );
}

// ================================================================ Mappings
const MAP_TYPES: { id: string; label: string; local: string; list?: string }[] = [
  { id: "room_type", label: "Room types", local: "OnePMS room type" },
  { id: "rate_plan", label: "Rate plans", local: "OnePMS rate plan" },
  { id: "source", label: "Sources", local: "Reservation source", list: "source" },
  { id: "guarantee", label: "Guarantees", local: "Hold type", list: "hold_type" },
  { id: "market", label: "Markets", local: "Market", list: "market" },
];

function MappingsTab({ preset, onDone }: { preset?: { mappingType: string; remoteCode: string } | null; onDone?: () => void }) {
  const { data, error, reload } = useLoad<any>("/integrations/shr/mappings");
  const { can } = useMe();
  const { busy, run } = useRun();
  const [edit, setEdit] = useState<any>(preset ? { mappingType: preset.mappingType, remoteCode: preset.remoteCode, isActive: true, sendAri: true, scope: "" } : null);
  const [valid, setValid] = useState<any>(null);
  if (!data) return <Loading error={error} />;
  const canEdit = can("integration.config");
  const status = (m: any) => (data.validation.rows.find((r: any) => r.id === m.id) ?? {}) as any;
  return (
    <>
      <div className="action-row" style={{ marginBottom: 12 }}>
        <button className="btn" disabled={busy === "v"} onClick={async () => setValid(await run("v", () => api("POST", "/integrations/shr/mappings/validate")))}><ShieldCheck size={16} /> Validate</button>
        {canEdit && <button className="btn" disabled={busy === "s"} onClick={() => run("s", () => api<any>("POST", "/integrations/shr/mappings/suggest"), (r) => `${r.added} mapping(s) added`).then(reload)}>Create mock mappings (same codes)</button>}
      </div>
      {(valid ?? data.validation) && (() => {
        const v = valid ?? data.validation;
        return (v.invalid || v.unmappedRoomTypes.length || v.unmappedRatePlans.length) ? (
          <div className="warn-box" style={{ marginBottom: 12 }}>
            {v.invalid ? <div>{v.invalid} mapping(s) point at something that no longer exists.</div> : null}
            {v.unmappedRoomTypes.length ? <div>Room types without an SHR code: {v.unmappedRoomTypes.join(", ")}</div> : null}
            {v.unmappedRatePlans.length ? <div>Rate plans without an SHR code (not sent to SHR): {v.unmappedRatePlans.join(", ")}</div> : null}
          </div>
        ) : <div className="info-box" style={{ marginBottom: 12 }}><CheckCircle2 size={14} /> All mappings are valid.</div>;
      })()}
      {MAP_TYPES.map((t) => {
        const rows = data.mappings.filter((m: any) => m.mappingType === t.id);
        return (
          <Panel key={t.id} title={t.label} sub={t.id === "room_type" ? "Mapped by OnePMS room type (not by name). One SHR code per room type." : t.id === "rate_plan" ? "Send ARI publishes this rate's prices and restrictions to SHR." : "Values come from Administration → Reservation lists."}
            actions={canEdit ? <button className="btn sm" onClick={() => setEdit({ mappingType: t.id, remoteCode: "", isActive: true, sendAri: true, scope: "", currency: "USD" })}><Plus size={14} /> Add</button> : undefined}>
            {!rows.length ? <div className="empty-note">No {t.label.toLowerCase()} mapped yet.</div> : (
              <SmartTable id="settingsshr-1"><table className="data-table compact">
                <thead><tr><th>{t.local}</th><th>OnePMS code</th><th>SHR code</th>{t.id === "rate_plan" && <><th>Room type</th><th>Currency</th><th>Send ARI</th></>}<th>Enabled</th><th>Status</th><th /></tr></thead>
                <tbody>{rows.map((m: any) => {
                  const st = status(m);
                  const local = t.id === "room_type" ? data.roomTypes.find((x: any) => x.id === m.localId)?.name : t.id === "rate_plan" ? data.ratePlans.find((x: any) => x.id === m.localId)?.name : data.lists.find((x: any) => x.list === t.list && x.code === m.localCode)?.label;
                  return (
                    <tr key={m.id}>
                      <td>{local ?? <span className="muted">missing</span>}</td><td><b>{m.localCode}</b></td><td className="mono">{m.remoteCode}</td>
                      {t.id === "rate_plan" && <><td>{m.scope || "All"}</td><td>{m.currency ?? "USD"}</td><td>{m.sendAri ? "Yes" : "No"}</td></>}
                      <td>{m.isActive ? "Yes" : "No"}</td>
                      <td>{st.status === "ok" ? <span className="pill green">OK</span> : st.status === "disabled" ? <span className="pill">Disabled</span> : <span className="pill red" title={st.problem}>{st.problem ?? "Problem"}</span>}</td>
                      <td>{canEdit && <span className="action-row">
                        <button className="btn sm" onClick={() => setEdit({ ...m })}>Edit</button>
                        <button className="btn sm" onClick={() => run("t" + m.id, () => api("PATCH", `/integrations/shr/mappings/${m.id}`, { isActive: !m.isActive }), m.isActive ? "Disabled" : "Enabled").then(reload)}>{m.isActive ? "Disable" : "Enable"}</button>
                      </span>}</td>
                    </tr>
                  );
                })}</tbody>
              </table></SmartTable>
            )}
          </Panel>
        );
      })}
      <Sheet open={!!edit} onClose={() => setEdit(null)}>
        {edit && <MappingForm m={edit} data={data} onDone={() => { setEdit(null); reload(); onDone?.(); }} />}
      </Sheet>
    </>
  );
}

function MappingForm({ m, data, onDone }: { m: any; data: any; onDone: () => void }) {
  const t = MAP_TYPES.find((x) => x.id === m.mappingType)!;
  const [f, setF] = useState<any>({ ...m, localId: m.localId ?? "", localCode: m.localCode ?? "" });
  const { busy, run } = useRun();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body: any = { remoteCode: f.remoteCode, isActive: f.isActive, sendAri: f.sendAri, scope: f.scope ?? "", ...(t.list ? { localCode: f.localCode } : { localId: f.localId || null }), ...(m.mappingType === "rate_plan" ? { currency: f.currency || "USD" } : {}) };
    const r = await run("save", () => (m.id ? api("PATCH", `/integrations/shr/mappings/${m.id}`, body) : api("POST", "/integrations/shr/mappings", { mappingType: m.mappingType, ...body })), "Mapping saved");
    if (r) onDone();
  };
  const options = t.id === "room_type" ? data.roomTypes : t.id === "rate_plan" ? data.ratePlans : data.lists.filter((x: any) => x.list === t.list);
  return (
    <form className="sheet-form" onSubmit={submit}>
      <h2>{m.id ? "Edit" : "Add"} {t.label.toLowerCase().replace(/s$/, "")} mapping</h2>
      <Field label={t.local}>
        {t.list
          ? <select value={f.localCode} onChange={(e) => setF({ ...f, localCode: e.target.value })} required><option value="">Pick…</option>{options.map((o: any) => <option key={o.code} value={o.code}>{o.code} · {o.label}</option>)}</select>
          : <select value={f.localId} onChange={(e) => setF({ ...f, localId: e.target.value })} required><option value="">Pick…</option>{options.map((o: any) => <option key={o.id} value={o.id} disabled={!o.isActive}>{o.code} · {o.name}{o.isActive ? "" : " (not in use)"}</option>)}</select>}
      </Field>
      <Field label="SHR code" hint="Exactly as SHR has it (case matters)."><input value={f.remoteCode} onChange={(e) => setF({ ...f, remoteCode: e.target.value.trim() })} required maxLength={40} /></Field>
      {t.id === "rate_plan" && <>
        <Field label="Only for room type" hint="Leave empty for all room types."><select value={f.scope ?? ""} onChange={(e) => setF({ ...f, scope: e.target.value })}><option value="">All room types</option>{data.roomTypes.map((r: any) => <option key={r.id} value={r.code}>{r.code}</option>)}</select></Field>
        <Field label="Currency"><input value={f.currency ?? "USD"} maxLength={3} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></Field>
        <label className="check"><input type="checkbox" checked={f.sendAri} onChange={(e) => setF({ ...f, sendAri: e.target.checked })} /> Send ARI (prices and restrictions) to SHR</label>
      </>}
      <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Enabled</label>
      <button className="btn primary block" disabled={busy === "save"}>Save</button>
    </form>
  );
}

// ================================================================ Activity
function ActivityTab() {
  const [filter, setFilter] = useState({ direction: "", status: "", test: "hide", q: "" });
  const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
  const { data, error, reload } = useLoad<any>(`/integrations/shr/messages${qs ? `?${qs}` : ""}`);
  const [open, setOpen] = useState<string | null>(null);
  const { can } = useMe();
  return (
    <>
      <div className="action-row" style={{ marginBottom: 12, flexWrap: "wrap" }}>
        <select className="select-sm" value={filter.direction} onChange={(e) => setFilter({ ...filter, direction: e.target.value })}><option value="">Both directions</option><option value="inbound">SHR → OnePMS</option><option value="outbound">OnePMS → SHR</option></select>
        <select className="select-sm" value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}><option value="">Any result</option>{Object.entries(STATUS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select>
        <select className="select-sm" value={filter.test} onChange={(e) => setFilter({ ...filter, test: e.target.value })}><option value="hide">Real only</option><option value="">Real and mock tests</option><option value="only">Mock tests only</option></select>
        <input className="select-sm" placeholder="Message ID, SHR # or confirmation" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} style={{ minWidth: 240 }} />
        <button className="btn sm" onClick={reload}><RefreshCcw size={14} /> Refresh</button>
        {data && <span className="muted">{data.counts.queued} waiting · {data.counts.dead} failed</span>}
      </div>
      {!data ? <Loading error={error} /> : !data.rows.length ? <div className="panel"><div className="empty-note">No SHR messages yet.</div></div> : (
        <div className="panel"><SmartTable id="settingsshr-2"><table className="data-table compact">
          <thead><tr><th>Timestamp</th><th>Direction</th><th>Message type</th><th>Reservation</th><th>Confirmation</th><th>Message ID</th><th>HTTP</th><th>Result</th><th>Retries</th></tr></thead>
          <tbody>{data.rows.map((m: any) => (
            <tr key={m.id} className={can("integration.logs") ? "clickable" : ""} onClick={() => can("integration.logs") && setOpen(m.id)}>
              <td>{when(m.createdAt)}</td>
              <td>{m.direction === "inbound" ? "SHR → OnePMS" : "OnePMS → SHR"}</td>
              <td>{m.operation ?? m.messageType}{m.isTest && <span className="test-badge">Test</span>}</td>
              <td>{m.confirmationNumber ?? ""}</td>
              <td className="mono">{m.externalReservationId ?? m.crsConfirmation ?? ""}</td>
              <td className="mono" title={m.messageId}>{String(m.messageId).slice(-12)}</td>
              <td>{m.httpStatus ?? ""}</td>
              <td>{statusPill(m.status)}{m.lastError && <small className="muted" style={{ display: "block", maxWidth: 280 }}>{m.lastError}</small>}</td>
              <td>{Math.max(0, m.retryCount - 1)}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable></div>
      )}
      <Sheet open={!!open} wide onClose={() => setOpen(null)}>{open && <MessageDetail id={open} onChanged={reload} />}</Sheet>
    </>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <pre className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", background: "var(--surface-soft)", border: "1px solid var(--border)", borderRadius: 10, padding: 12, fontSize: 12, maxHeight: 420, overflow: "auto" }}>{children}</pre>;
}
const pretty = (xml: string | null | undefined) => (xml ? xml.replace(/></g, ">\n<") : "—");
const json = (v: unknown) => (v == null ? "—" : JSON.stringify(v, null, 2));

function DebugTabs({ parts }: { parts: [string, ReactNode][] }) {
  const [t, setT] = useState(parts[0]![0]);
  return (
    <>
      <div className="seg" style={{ display: "flex", flexWrap: "wrap", margin: "8px 0" }}>{parts.map(([k]) => <button type="button" key={k} className={t === k ? "active" : ""} onClick={() => setT(k)}>{k}</button>)}</div>
      {parts.find(([k]) => k === t)?.[1]}
    </>
  );
}

function MessageDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { data, error, reload } = useLoad<any>(`/integrations/shr/messages/${id}`);
  const { can } = useMe();
  const { busy, run } = useRun();
  if (!data) return <Loading error={error} />;
  return (
    <div className="sheet-form">
      <h2><FileCode size={18} /> {data.operation ?? data.messageType} {statusPill(data.status)} {data.isTest && <span className="test-badge">Test</span>}</h2>
      <p className="muted">{data.direction === "inbound" ? "SHR → OnePMS" : "OnePMS → SHR"} · {when(data.createdAt)} · {data.mode.toUpperCase()} · message <span className="mono">{data.externalMessageId}</span></p>
      {data.reservation && <p>Reservation <a href={`#/reservations/${data.reservationId}`}><b>{data.reservation.confirmationNumber}</b></a>{data.reservation.isTest && <span className="test-badge">Test reservation</span>}</p>}
      {data.lastError && <div className="form-error">{data.lastError}</div>}
      {can("integration.retry") && data.status !== "succeeded" && data.status !== "processing" && (
        <button className="btn" disabled={busy === "r"} onClick={() => run("r", () => api<any>("POST", `/integrations/shr/messages/${id}/retry`), (r) => `Now: ${STATUS[r.status]?.[0] ?? r.status}`).then(() => { reload(); onChanged(); })}><RotateCcw size={16} /> Retry</button>
      )}
      <DebugTabs parts={[
        ["Request XML", <Code>{pretty(data.requestXml)}</Code>],
        ["Response XML", <Code>{pretty(data.responseXml)}</Code>],
        ["Parsed object", <Code>{json(data.payload)}</Code>],
        ["Mapping result", <Code>{json(data.mappingResult)}</Code>],
        ["Database result", <Code>{json(data.dbResult)}</Code>],
        ["Errors", <Code>{data.errors.length ? json(data.errors) : "None"}</Code>],
        ["Retry history", <Code>{json(data.attempts.map((a: any) => ({ attempt: a.attemptNumber, at: a.createdAt, http: a.httpStatus, ms: a.durationMs, error: a.error })))}</Code>],
      ]} />
    </div>
  );
}

// ================================================================ Errors
const REASONS: Record<string, string> = {
  unknown_room_code: "Unknown room code", unknown_rate_code: "Unknown rate code", unknown_source: "Unknown source", unknown_guarantee: "Unknown guarantee",
  invalid_reservation: "Invalid reservation data", unknown_room_mapping: "Room type not mapped (ARI)", no_availability: "No availability (not overbooked)",
  not_found: "Reservation not in OnePMS", reservation_rejected: "Rejected by reservation rules", malformed_xml: "Malformed XML", auth_failure: "Authentication failed",
  unknown_message: "Unknown message type", unsupported_message: "Not supported yet", retries_exhausted: "Failed after all retries", rejected_by_shr: "Rejected by SHR",
  blocked: "Blocked (production safety)", interface_off: "Received while switched off", hotel_code: "Wrong hotel code", processing_error: "Processing error",
};
const MAPPABLE: Record<string, string> = { unknown_room_code: "room_type", unknown_rate_code: "rate_plan", unknown_source: "source", unknown_guarantee: "guarantee" };

/** How an error was closed, in plain words (the full note is in the tooltip). */
const RESOLVED: Record<string, { label: string; cls: string }> = {
  expected_test: { label: "✓ Expected (mock test passed)", cls: "green" },
  reprocessed: { label: "✓ Processed again", cls: "green" },
  manually_entered: { label: "Entered by hand", cls: "" },
  ignored: { label: "Ignored", cls: "" },
  mock_cleanup: { label: "Cleared with mock data", cls: "" },
  reset: { label: "Cleared by reset", cls: "" },
};

function ErrorsTab() {
  const [show, setShow] = useState<"open" | "all">("open");
  const [tests, setTests] = useState(false);
  const { data, error, reload } = useLoad<any>(`/integrations/shr/errors?show=${show}&tests=${tests ? 1 : 0}`);
  const { can } = useMe();
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [xml, setXml] = useState<string | null>(null);
  const [map, setMap] = useState<{ mappingType: string; remoteCode: string } | null>(null);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <div className="action-row" style={{ marginBottom: 12 }}>
        <div className="seg" style={{ display: "inline-flex" }}><button className={show === "open" ? "active" : ""} onClick={() => setShow("open")}>Open</button><button className={show === "all" ? "active" : ""} onClick={() => setShow("all")}>All</button></div>
        {(data.testCount > 0 || tests) && <label style={{ display: "flex", alignItems: "center", gap: 8 }}><input type="checkbox" checked={tests} onChange={(e) => setTests(e.target.checked)} /> Show mock test errors ({data.testCount})</label>}
        <span className="muted">Nothing is ever assigned to a guessed room, rate or source: fix the mapping, then Retry Processing.</span>
      </div>
      {!data.rows.length ? <div className="panel"><div className="empty-note"><CheckCircle2 /> No {show === "open" ? "open " : ""}errors.</div></div> : (
        <div className="panel"><SmartTable id="settingsshr-3"><table className="data-table compact">
          <thead><tr><th>Timestamp</th><th>Reservation</th><th>External ID</th><th>SHR code</th><th>Reason</th><th>Raw payload</th><th>Actions</th></tr></thead>
          <tbody>{data.rows.map((e: any) => (
            <tr key={e.id}>
              <td>{when(e.createdAt)}</td>
              <td>{e.confirmationNumber ?? ""}{e.isTest && <span className="test-badge">Test</span>}</td>
              <td className="mono">{e.externalReservationId ?? ""}</td>
              <td className="mono">{e.remoteCode ?? ""}</td>
              <td><b>{REASONS[e.reason] ?? e.reason}</b><small className="muted" style={{ display: "block", maxWidth: 320 }}>{e.detail}</small>
                {e.isTest && !e.resolvedAt && <small style={{ display: "block" }}><span className="pill green" title="A mock test made this error on purpose to prove OnePMS catches it. Delete Mock Test Data clears it.">Expected (mock test)</span></small>}
                {e.resolvedAt && <small style={{ display: "block", marginTop: 4 }}><span className={`pill ${RESOLVED[e.resolution]?.cls ?? ""}`} title={e.resolutionNote ?? ""}>{RESOLVED[e.resolution]?.label ?? e.resolution}</span>{e.resolution !== "expected_test" && e.resolutionNote ? <> {e.resolutionNote}</> : null}</small>}</td>
              <td>{e.requestXml ? <button className="btn sm" onClick={() => setXml(e.requestXml)}>View XML</button> : <span className="muted">—</span>}</td>
              <td>{!e.resolvedAt && <span className="action-row">
                {MAPPABLE[e.reason] && can("integration.config") && <button className="btn sm" onClick={() => setMap({ mappingType: MAPPABLE[e.reason]!, remoteCode: e.remoteCode ?? "" })}>Create Mapping</button>}
                {can("integration.retry") && <button className="btn sm" disabled={busy === e.id} onClick={() => run(e.id, () => api<any>("POST", `/integrations/shr/errors/${e.id}/retry`), (r) => (r.status === "succeeded" ? "Processed" : `Still failing: ${r.lastError ?? r.status}`)).then(reload)}><RotateCcw size={14} /> Retry Processing</button>}
                {can("integration.retry") && <button className="btn sm" onClick={async () => {
                  const reason = await dialog.ask({ title: "Ignore this error?", message: "It stays in the log and the change history with your reason.", input: { label: "Reason (required)", multiline: true }, ok: "Ignore" });
                  if (reason) run("i" + e.id, () => api("POST", `/integrations/shr/errors/${e.id}/ignore`, { reason }), "Ignored").then(reload);
                }}>Ignore</button>}
              </span>}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable></div>
      )}
      <Sheet open={!!xml} wide onClose={() => setXml(null)}>{xml && <div className="sheet-form"><h2>Raw payload</h2><p className="muted">Passwords and card numbers are masked.</p><Code>{pretty(xml)}</Code></div>}</Sheet>
      <Sheet open={!!map} wide onClose={() => setMap(null)}>{map && <div className="sheet-form"><h2>Create mapping for {map.remoteCode}</h2><MappingsTab preset={map} onDone={() => { setMap(null); reload(); }} /></div>}</Sheet>
    </>
  );
}

/** Addresses that only exist inside a building's own network (SHR can never come from these). */
function privateIps(text: string) {
  return (text ?? "").split(/[\s,]+/).filter((ip) => /^(10\.|192\.168\.|127\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(ip));
}

// ================================================================ Test Center
function TestCenterTab() {
  const { data, error, reload } = useLoad<any>("/integrations/shr/tests");
  const { can } = useMe();
  const dialog = useDialog();
  const toast = useToast();
  const { busy, run } = useRun();
  const [last, setLast] = useState<any[]>([]);
  const [detail, setDetail] = useState<string | null>(null);
  const [arrival, setArrival] = useState<"future" | "today">("future");
  const [clearHistory, setClearHistory] = useState(false);
  if (!data) return <Loading error={error} />;
  const ready = data.mockReady && can("integration.config");
  const rc = data.realConnection;
  const groups = [...new Set(data.catalog.map((t: any) => t.group))] as string[];
  const one = async (key: string) => {
    const r = await run(key, () => api<any>("POST", `/integrations/shr/tests/${key}/run`, { arrival }));
    if (r) { setLast([r]); toast(`${r.result === "passed" ? "PASSED" : "FAILED"}: ${data.catalog.find((t: any) => t.key === key)?.label}`, r.result === "passed" ? undefined : "error"); reload(); }
  };
  const results = last.length ? last : [];
  return (
    <>
      <Panel title="SHR MOCK TEST CENTER" sub="Fake SHR messages through the real OnePMS endpoint, reservation engine, inventory, change history and log.">
        <div className="form-section">
          <div className="kpis" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", marginBottom: 12 }}>
            <div className="kpi"><div className="label">Environment</div><div style={{ fontWeight: 700 }}>{data.environment.toUpperCase()}{!data.enabled && " (off)"}</div></div>
            <div className="kpi" title={rc.note}><div className="label">Real SHR connection</div><div style={{ fontWeight: 700, color: rc.state === "CONNECTED" ? "var(--success)" : rc.state === "FAILING" ? "var(--danger)" : undefined }}>{rc.state}</div></div>
            <div className="kpi"><div className="label">Mock server</div><div style={{ fontWeight: 700, color: "var(--success)" }}>{data.mockServer}</div></div>
            <div className="kpi"><div className="label">Last test</div><div style={{ fontWeight: 600 }}>{data.lastTest ? `${when(data.lastTest.createdAt)} · ${data.lastTest.result.toUpperCase()}` : "—"}</div></div>
          </div>
          <p className="muted">OnePMS inbound endpoint: <span className="mono">{data.inboundEndpoint}</span></p>
          <div className="warn-box"><TriangleAlert size={14} /> Mock Mode uses fake SHR messages only. No rates, reservations, or inventory will be sent to real SHR.</div>
          {!data.mockReady && (data.environment === "uat" || data.environment === "production")
            ? <div className="info-box" style={{ marginTop: 10 }}><b>You're in {data.environment.toUpperCase()}.</b> Mock tests only run in MOCK. {data.environment.toUpperCase()} talks to the real SHR: {rc.note} Then record each UAT result on the Certification tab.</div>
            : !data.mockReady && <div className="form-error" style={{ marginTop: 10 }}>Tests run only when the interface is on and the environment is MOCK (Connection tab).</div>}
        </div>
      </Panel>

      <Panel title="Run tests" actions={<button className="btn primary" disabled={!ready || !!busy} onClick={async () => {
        const r = await run("all", () => api<any>("POST", "/integrations/shr/tests/run-all", { arrival }));
        if (r) { setLast(r.runs); toast(`${r.passed} of ${r.total} passed`, r.passed === r.total ? undefined : "error"); reload(); }
      }}><Play size={16} /> {busy === "all" ? "Running…" : "RUN ALL MOCK TESTS"}</button>}>
        <div className="form-section" style={{ display: "grid", gap: 14 }}>
          <Field label="Fake reservations arrive" hint={arrival === "today" ? "They show on today's dashboard with a Test badge. They're never counted, never made no-shows, and Delete Mock Test Data removes them." : "30 days ahead, so tonight's front desk never sees them."}>
            <select value={arrival} onChange={(e) => setArrival(e.target.value as "future" | "today")} style={{ maxWidth: 320 }}>
              <option value="future">In 30 days (safe)</option>
              <option value="today">Today (show on dashboard)</option>
            </select>
          </Field>
          {groups.map((g) => (
            <div key={g}>
              <div className="admin-group" style={{ marginBottom: 6 }}>{g}</div>
              <div className="action-row" style={{ flexWrap: "wrap" }}>
                {data.catalog.filter((t: any) => t.group === g).map((t: any) => <button key={t.key} className="btn sm" disabled={!ready || !!busy} onClick={() => one(t.key)}>{busy === t.key ? "Running…" : t.label}</button>)}
              </div>
            </div>
          ))}
        </div>
        {!!results.length && <SmartTable id="settingsshr-4"><table className="data-table compact">
          <thead><tr><th>Test</th><th>Result</th><th>Why</th><th /></tr></thead>
          <tbody>{results.map((r: any) => <ResultRow key={r.id} r={r} label={data.catalog.find((t: any) => t.key === r.test)?.label ?? r.test} onDetail={setDetail} />)}</tbody>
        </table></SmartTable>}
      </Panel>

      <Panel title="Test history" sub="Deleting a result never deletes the message log or change history."
        actions={can("integration.config") ? <button className="btn danger" disabled={!!busy} onClick={async () => {
          const typed = await dialog.ask({ title: "Delete Mock Test Data", message: <>Mock test reservations are cancelled (their room nights go back to inventory) and hidden from every list and report. Only reservations proven to be mock data are touched: TEST, made in MOCK, SHR id MOCK-SHR-…, and no charges or payments. Real reservations are never touched. {data.mockData} mock reservation(s) now.</>, input: { label: "Type DELETE MOCK DATA to confirm", placeholder: "DELETE MOCK DATA" }, ok: "Delete mock data", danger: true });
          if (typed == null) return;
          const r = await run("clean", () => api<any>("POST", "/integrations/shr/tests/cleanup", { confirm: typed, history: clearHistory }));
          if (r) { setLast([]); toast(`Removed ${r.deleted} mock reservation(s), cleared ${r.errorsClosed} test error(s)${r.historyDeleted ? `, deleted ${r.historyDeleted} test result(s)` : ""}${r.kept.length ? `. Kept ${r.kept.length} with charges or payments: ${r.kept.join(", ")}` : ""}`); reload(); }
        }}><Trash2 size={16} /> Delete Mock Test Data</button> : undefined}>
        {can("integration.config") && <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 20px 0" }}><input type="checkbox" checked={clearHistory} onChange={(e) => setClearHistory(e.target.checked)} /> Also delete the test history below (the Certification checklist keeps its mock results)</label>}
        {!data.runs.length ? <div className="empty-note">No tests yet.</div> : (
          <SmartTable id="settingsshr-5"><table className="data-table compact">
            <thead><tr><th>Timestamp</th><th>Test</th><th>Result</th><th>Message ID</th><th>Reservation</th><th>Duration</th><th>Environment</th><th>Failure reason</th><th /></tr></thead>
            <tbody>{data.runs.map((r: any) => (
              <tr key={r.id}>
                <td>{when(r.createdAt)}</td><td>{data.catalog.find((t: any) => t.key === r.test)?.label ?? r.test}</td>
                <td>{r.result === "passed" ? <span className="pill green">PASSED</span> : <span className="pill red">FAILED</span>}</td>
                <td className="mono" title={r.messageId ?? ""}>{r.messageId ? String(r.messageId).slice(-12) : ""}</td>
                <td>{r.reservationId && r.confirmationNumber ? <a href={`#/reservations/${r.reservationId}`}>{r.confirmationNumber}</a> : ""}</td>
                <td>{r.durationMs} ms</td><td>{r.environment.toUpperCase()}</td>
                <td className="wrap" style={{ maxWidth: 300 }}>{r.failureReason ?? ""}</td>
                <td><span className="action-row">
                  {can("integration.logs") && <button className="btn sm" onClick={() => setDetail(r.id)}>View Details</button>}
                  {ready && <button className="btn sm" disabled={!!busy} onClick={() => one(r.test)}>Re-run</button>}
                  {can("integration.config") && <button className="btn sm" onClick={async () => {
                    if (await dialog.confirm({ title: "Delete this test result?", message: "Only the result is removed. The message log and change history stay.", ok: "Delete", danger: true })) run("d" + r.id, () => api("DELETE", `/integrations/shr/tests/runs/${r.id}`), "Test result deleted").then(reload);
                  }}>Delete</button>}
                </span></td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </Panel>
      <Sheet open={!!detail} wide onClose={() => setDetail(null)}>{detail && <TestDetail id={detail} />}</Sheet>
    </>
  );
}

function ResultRow({ r, label, onDetail }: { r: any; label: string; onDetail: (id: string) => void }) {
  const { can } = useMe();
  return (
    <tr>
      <td>{label}</td>
      <td>{r.result === "passed" ? <span className="pill green">PASSED</span> : <span className="pill red">FAILED</span>}</td>
      <td className="wrap" style={{ maxWidth: 360 }}>{r.failureReason ?? "All assertions held"}</td>
      <td><span className="action-row">
        {r.reservationId && <a className="btn sm" href={`#/reservations/${r.reservationId}`}>Open Reservation</a>}
        {r.messageId && <a className="btn sm" href={`#/settings/shr/activity`}>Open Integration Log</a>}
        {can("integration.logs") && <button className="btn sm" onClick={() => onDetail(r.id)}>View XML</button>}
      </span></td>
    </tr>
  );
}

function TestDetail({ id }: { id: string }) {
  const { data, error } = useLoad<any>(`/integrations/shr/tests/runs/${id}`);
  if (!data) return <Loading error={error} />;
  const d = data.details ?? {};
  return (
    <div className="sheet-form">
      <h2>{data.test} {data.result === "passed" ? <span className="pill green">PASSED</span> : <span className="pill red">FAILED</span>}</h2>
      <p className="muted">{when(data.createdAt)} · {data.durationMs} ms · {data.environment.toUpperCase()}{data.confirmationNumber && <> · <a href={`#/reservations/${data.reservationId}`}>{data.confirmationNumber}</a></>}</p>
      <ul className="plain-list">{(d.assertions ?? []).map((a: any, i: number) => <li key={i}>{a.ok ? <CheckCircle2 size={14} color="var(--success)" /> : <XCircle size={14} color="var(--danger)" />} {a.name}{a.detail && <small className="muted"> — {a.detail}</small>}</li>)}</ul>
      <DebugTabs parts={[
        ["Request XML", <Code>{pretty(d.requestXml)}</Code>],
        ["Response XML", <Code>{pretty(d.responseXml)}</Code>],
        ["Parsed object", <Code>{json(d.parsed)}</Code>],
        ["Mapping result", <Code>{json(d.mapping)}</Code>],
        ["Database result", <Code>{json(d.dbResult)}</Code>],
        ["Acknowledgement", <Code>{json(d.ack)}</Code>],
        ["Retry history", <Code>{json(d.retryHistory)}</Code>],
      ]} />
    </div>
  );
}

// ================================================================ Certification
function CertificationTab() {
  const { data, error, reload } = useLoad<any>("/integrations/shr/certification");
  const info = useLoad<any>("/integrations/shr");
  const { can } = useMe();
  const dialog = useDialog();
  const { busy, run } = useRun();
  const [act, setAct] = useState<any>(null);
  if (!data || !info.data) return <Loading error={error ?? info.error} />;
  const owner = info.data.can.owner;
  const env = info.data.connection.environment;
  const mark = async (key: string, status: "passed" | "failed") => {
    const evidence = await dialog.ask({ title: `Record UAT result: ${status.toUpperCase()}`, message: "What did SHR confirm? (test case, date, contact)", input: { label: "Evidence", multiline: true }, ok: "Save" });
    if (evidence) run(key, () => api("POST", `/integrations/shr/certification/${key}`, { status, evidence }), "UAT result saved").then(reload);
  };
  const cell = (v: string | null) => (v === "passed" ? <span className="pill green">Passed</span> : v === "failed" ? <span className="pill red">Failed</span> : <span className="muted">Not run</span>);
  return (
    <>
      <div className="warn-box" style={{ marginBottom: 14 }}><ShieldCheck size={14} /> {data.note}</div>
      <div className="kpis" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", marginBottom: 18 }}>
        <div className="kpi"><div className="label">Mock: passed</div><div className="value">{data.mock.passed} / {data.mock.total}</div></div>
        <div className="kpi"><div className="label">UAT: passed</div><div className="value">{data.uat.passed} / {data.uat.total}</div></div>
        {data.sections.map((s: any) => <div className="kpi" key={s.section}><div className="label">{s.section}</div><div className="cert-split">
          <span className={s.mock.passed === s.mock.total ? "ok" : ""}><small>Mock</small>{s.mock.passed}/{s.mock.total}</span>
          <span className={s.uat.passed === s.uat.total ? "ok" : ""}><small>UAT</small>{s.uat.passed}/{s.uat.total}</span>
        </div></div>)}
        <div className="kpi"><div className="label">Production Ready</div><div className="value" style={{ color: data.productionReady ? "var(--success)" : "var(--danger)" }}>{data.productionReady ? "YES" : "NO"}</div></div>
      </div>
      {!data.productionReady && <div className="info-box" style={{ marginBottom: 14 }}><b>Before production:</b><ul className="plain-list">{data.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul></div>}

      {[...new Set(data.items.map((i: any) => i.section))].map((sec: any) => (
        <Panel key={sec} title={sec}>
          <SmartTable id="settingsshr-6"><table className="data-table compact">
            <thead><tr><th>Test</th><th>Mock</th><th>UAT</th><th>UAT evidence</th><th /></tr></thead>
            <tbody>{data.items.filter((i: any) => i.section === sec).map((i: any) => (
              <tr key={i.key}>
                <td><b>{i.label}</b><small className="muted" style={{ display: "block" }}>Mock tests: {i.tests.join(", ")}</small></td>
                <td>{cell(i.mock)}</td><td>{cell(i.uat)}</td><td className="wrap" style={{ maxWidth: 280 }}>{i.uatEvidence ?? ""}</td>
                <td>{can("integration.config") && env === "uat" && <span className="action-row">
                  <button className="btn sm" disabled={busy === i.key} onClick={() => mark(i.key, "passed")}>UAT passed</button>
                  <button className="btn sm" disabled={busy === i.key} onClick={() => mark(i.key, "failed")}>UAT failed</button>
                </span>}</td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        </Panel>
      ))}

      <Panel title="Cutover" sub={`Current environment: ${env.toUpperCase()}${data.uatCompletedAt ? ` · UAT complete ${when(data.uatCompletedAt)}` : ""}${data.productionActivatedAt ? ` · production since ${when(data.productionActivatedAt)}` : ""}`}>
        <div className="form-section">
          <p>Order: <b>MOCK</b> tests → <b>SHADOW</b> (check real SHR messages, save nothing) → <b>UAT</b> with SHR → SHR approval → <b>PRODUCTION</b>. Your current PMS is never switched off by OnePMS.</p>
          <div className="action-row">
            {owner && !data.uatCompletedAt && <button className="btn" disabled={data.uat.passed < data.uat.total || busy === "uat"} onClick={async () => {
              const typed = await dialog.ask({ title: "Mark UAT complete?", message: "Only when SHR has confirmed every UAT test passed.", input: { label: "Type UAT COMPLETE" }, ok: "Mark complete" });
              if (typed === "UAT COMPLETE") run("uat", () => api("POST", "/integrations/shr/uat-complete"), "UAT marked complete").then(reload);
            }}>Mark UAT complete</button>}
            {owner && env !== "production" && <button className="btn primary" onClick={() => setAct({ endpoint: "", username: "", password: "", confirm: "", oldPms: false })}>Activate production…</button>}
            {owner && env === "production" && <button className="btn danger" onClick={async () => {
              if (await dialog.confirm({ title: "Leave production?", message: "OnePMS stops being the live SHR interface. Make sure your previous PMS (or the old interface) is live again first.", ok: "Switch to SHADOW", danger: true })) run("off", () => api("POST", "/integrations/shr/deactivate", { environment: "shadow" }), "Now in SHADOW").then(() => { reload(); info.reload(); });
            }}>Take out of production</button>}
            {!owner && <span className="muted">Only the Owner can mark UAT complete or activate production.</span>}
          </div>
        </div>
      </Panel>

      <Sheet open={!!act} onClose={() => setAct(null)}>
        {act && (
          <form className="sheet-form" onSubmit={async (e) => {
            e.preventDefault();
            const r = await run("act", () => api("POST", "/integrations/shr/activate-production", { endpoint: act.endpoint, username: act.username, password: act.password, confirm: act.confirm, oldPmsConfirmed: act.oldPms }), "SHR production activated");
            if (r) { setAct(null); reload(); info.reload(); }
          }}>
            <h2>Activate SHR production</h2>
            {!data.productionReady && <div className="form-error">Not ready yet: {data.reasons.join("; ")}</div>}
            <Field label="Production endpoint (https)"><input value={act.endpoint} onChange={(e) => setAct({ ...act, endpoint: e.target.value })} required placeholder="https://" /></Field>
            <Field label="Production username"><input value={act.username} onChange={(e) => setAct({ ...act, username: e.target.value })} required autoComplete="off" /></Field>
            <Field label="Production password"><input type="password" value={act.password} onChange={(e) => setAct({ ...act, password: e.target.value })} required autoComplete="new-password" /></Field>
            <label className="check" style={{ alignItems: "flex-start" }}><input type="checkbox" checked={act.oldPms} onChange={(e) => setAct({ ...act, oldPms: e.target.checked })} />
              <span>Confirm your current PMS remains active until SHR approves production cutover. Confirm the old PMS interface has been disabled before OnePMS becomes authoritative.</span></label>
            <Field label="Type ACTIVATE SHR PRODUCTION"><input value={act.confirm} onChange={(e) => setAct({ ...act, confirm: e.target.value })} required /></Field>
            <button className="btn danger block" disabled={busy === "act" || !act.oldPms || act.confirm !== "ACTIVATE SHR PRODUCTION"}>Activate production</button>
          </form>
        )}
      </Sheet>
    </>
  );
}
