import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { api, dollars } from "../api";
import { Field, Loading, PageHead, Sheet, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const CATS: [string, string][] = [["hvac", "Heating / AC"], ["plumbing", "Plumbing"], ["electrical", "Electrical"], ["appliance", "Appliance"], ["furniture", "Furniture"], ["tv_internet", "TV / Internet"], ["door_lock", "Door / lock"], ["pest", "Pest"], ["other", "Other"]];
const PRI: Record<string, string> = { urgent: "red", normal: "orange", low: "" };
const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

export function Maintenance() {
  const { can } = useMe();
  const [view, setView] = useState<"open" | "done" | "all">("open");
  const { data, error, reload } = useLoad<any>(`/maintenance?view=${view}`);
  const [edit, setEdit] = useState<any | null>(null);
  if (!data) return <Loading error={error} />;
  const catName = Object.fromEntries(CATS);
  return (
    <>
      <PageHead eyebrow="Operations" title="Maintenance" sub="Work orders. Taking a room out of order removes it from sale until the date you pick."
        actions={can("maintenance.update") && <button className="btn primary" onClick={() => setEdit({})}><Plus size={16} /> New work order</button>} />
      <div className="subnav">{(["open", "done", "all"] as const).map((v) => <button key={v} className={view === v ? "active" : ""} onClick={() => setView(v)}>{v === "open" ? "Open" : v === "done" ? "Finished" : "All"}</button>)}</div>
      <div className="panel">
        {!data.tickets.length ? <div className="empty-note">No work orders here.</div> : (
          <SmartTable id="maintenance-1"><table className="data-table">
            <thead><tr><th>Room / place</th><th>Problem</th><th>Priority</th><th>Assigned</th><th>Status</th><th>Out of order</th><th>Reported</th></tr></thead>
            <tbody>{data.tickets.map((t: any) => (
              <tr key={t.id} className="clickable" onClick={() => setEdit(t)}>
                <td><b>{t.roomNumber ?? t.location}</b></td>
                <td>{catName[t.category] ?? t.category}<small className="muted" style={{ display: "block" }}>{t.description}</small></td>
                <td><span className={`pill ${PRI[t.priority]}`}>{t.priority}</span></td>
                <td>{t.assigneeName ?? <span className="muted">—</span>}</td>
                <td>{t.status.replace("_", " ")}{t.costCents != null && <small className="muted"> · {dollars(t.costCents)}</small>}</td>
                <td>{t.block ? <span className="pill red">until {t.block.endDate}</span> : ""}</td>
                <td><small className="muted">{new Date(t.createdAt).toLocaleDateString()} · {t.reporterName}</small></td>
              </tr>
            ))}</tbody>
          </table></SmartTable>
        )}
      </div>
      <Sheet open={!!edit} onClose={() => setEdit(null)}>
        {edit && <TicketForm t={edit} data={data} onDone={() => { setEdit(null); reload(); }} />}
      </Sheet>
    </>
  );
}

function TicketForm({ t, data, onDone }: { t: any; data: any; onDone: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const isNew = !t.id;
  const [f, setF] = useState({
    roomId: t.roomId ?? "", location: t.location ?? "", category: t.category ?? "hvac", priority: t.priority ?? "normal",
    description: t.description ?? "", assignedTo: t.assignedTo ?? "", status: t.status ?? "open", resolution: t.resolution ?? "",
    cost: t.costCents != null ? (t.costCents / 100).toFixed(2) : "", ooo: false, until: t.block?.endDate ?? addDays(data.businessDate, 1),
  });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });

  const send = async (body: object, msg: string) => {
    setBusy(true);
    try { await api(isNew ? "POST" : "PATCH", isNew ? "/maintenance" : `/maintenance/${t.id}`, body); toast(msg); onDone(); }
    catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (isNew) {
      send({
        roomId: f.roomId || null, location: f.location || undefined, category: f.category, priority: f.priority, description: f.description,
        assignedTo: f.assignedTo || null, ...(f.ooo ? { outOfOrderUntil: f.until } : {}),
      }, "Work order created");
    } else {
      send({
        assignedTo: f.assignedTo || null, status: f.status, priority: f.priority, resolution: f.resolution || null,
        costCents: f.cost === "" ? null : Math.round(Number(f.cost) * 100),
        ...(t.block && f.until !== t.block.endDate ? { outOfOrderUntil: f.until } : {}),
        ...(!t.block && f.ooo ? { outOfOrderUntil: f.until } : {}),
      }, "Saved");
    }
  };

  return (
    <form className="sheet-form" onSubmit={submit}>
      <h2>{isNew ? "New work order" : `${t.roomNumber ?? t.location} · ${t.category}`}</h2>
      {isNew ? <>
        <div className="form-grid cols-2">
          <Field label="Room"><select value={f.roomId} onChange={set("roomId")}><option value="">Not a room</option>{data.rooms.map((r: any) => <option key={r.id} value={r.id}>{r.number}</option>)}</select></Field>
          {!f.roomId && <Field label="Where?"><input value={f.location} onChange={set("location")} placeholder="Lobby, laundry, parking…" required /></Field>}
          <Field label="Type"><select value={f.category} onChange={set("category")}>{CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
          <Field label="Priority"><select value={f.priority} onChange={set("priority")}><option value="urgent">Urgent</option><option value="normal">Normal</option><option value="low">Low</option></select></Field>
        </div>
        <Field label="What's wrong?"><textarea value={f.description} onChange={set("description")} required minLength={3} /></Field>
      </> : <p className="muted" style={{ marginTop: 0 }}>{t.description}</p>}

      <div className="form-grid cols-2">
        <Field label="Assigned to"><select value={f.assignedTo} onChange={set("assignedTo")}><option value="">Nobody yet</option>{data.technicians.map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
        {!isNew && <Field label="Status"><select value={f.status} onChange={set("status")}>
          <option value="open">Open</option><option value="assigned">Assigned</option><option value="in_progress">In progress</option><option value="done">Done</option><option value="cancelled">Cancelled</option></select></Field>}
        {!isNew && <Field label="Priority"><select value={f.priority} onChange={set("priority")}><option value="urgent">Urgent</option><option value="normal">Normal</option><option value="low">Low</option></select></Field>}
      </div>
      {!isNew && <>
        <Field label="What was done"><textarea value={f.resolution} onChange={set("resolution")} placeholder="Required to finish" /></Field>
        <Field label="Cost (USD, optional)"><input type="number" min="0" step="0.01" value={f.cost} onChange={set("cost")} /></Field>
      </>}

      {can("room.block") && (f.roomId || t.roomId) && (
        <div className="inline-form">
          {t.block ? <>
            <b>Room is out of order until {t.block.endDate}</b>
            <Field label="Change return date"><input type="date" value={f.until} min={addDays(data.businessDate, 1)} onChange={set("until")} /></Field>
            <button type="button" className="btn" disabled={busy} onClick={() => send({ backInService: true, ...(f.status === "done" ? { status: "done", resolution: f.resolution || undefined } : {}) }, "Room back in service")}>Put room back in service now</button>
          </> : <>
            <label className="check"><input type="checkbox" checked={f.ooo} onChange={(e) => setF({ ...f, ooo: e.target.checked })} /> Take the room out of order</label>
            {f.ooo && <Field label="Back in service on"><input type="date" value={f.until} min={addDays(data.businessDate, 1)} onChange={set("until")} required /></Field>}
          </>}
        </div>
      )}
      <button className="btn primary block" disabled={busy}>{busy ? "Saving…" : isNew ? "Create work order" : "Save"}</button>
    </form>
  );
}
