/**
 * Automation Engine setup: "when X happens, do Y". Managers add rules that open
 * a task or raise an alert on an event or once a day. Rules can only create
 * tasks or alerts — they never move money or change a reservation.
 */
import { useState, type FormEvent } from "react";
import { Plus, Zap } from "lucide-react";
import { api } from "../api";
import { Field, Loading, PageHead, Sheet, Switch, useDialog, useLoad, useToast } from "../ui";

const CATS: [string, string][] = [["front_desk", "Front desk"], ["housekeeping", "Housekeeping"], ["maintenance", "Maintenance"], ["manager", "Manager"], ["general", "General"]];
const PRIS = ["low", "normal", "high", "urgent"];
const SEV: [string, string][] = [["info", "Info"], ["warning", "Warning"], ["critical", "Critical"]];

export function Automations() {
  const { data, error, reload } = useLoad<any>("/automations");
  const [edit, setEdit] = useState<any | null>(null);
  const toast = useToast();
  if (!data) return <Loading error={error} />;
  const trigLabel = Object.fromEntries(data.triggers.map((t: any) => [t.id, t.label]));
  const actLabel = Object.fromEntries(data.actions.map((a: any) => [a.id, a.label]));
  const toggle = async (a: any, enabled: boolean) => {
    try { await api("PATCH", `/automations/${a.id}`, { enabled }); reload(); } catch (e: any) { toast(e.message, "error"); }
  };
  return (
    <>
      <PageHead eyebrow="Management" title="Automations" sub="When something happens, open a task or send an alert — automatically. Rules only create tasks and alerts; they never touch money or reservations."
        actions={<button className="btn primary" onClick={() => setEdit({})}><Plus size={16} /> New automation</button>} />
      <div className="panel">
        {!data.automations.length ? <div className="empty-note"><Zap /> No automations yet. Add one to save your team repetitive steps.</div> : (
          <table className="data-table">
            <thead><tr><th>Name</th><th>When</th><th>Does</th><th>Run count</th><th>On</th></tr></thead>
            <tbody>{data.automations.map((a: any) => (
              <tr key={a.id} className="clickable" onClick={() => setEdit(a)}>
                <td><b>{a.name}</b></td>
                <td>{trigLabel[a.trigger] ?? a.trigger}</td>
                <td>{actLabel[a.action] ?? a.action}: <span className="muted">{a.config?.title ?? ""}</span></td>
                <td>{a.runCount}{a.lastRunAt && <small className="muted" style={{ display: "block" }}>last {new Date(a.lastRunAt).toLocaleDateString()}</small>}</td>
                <td onClick={(e) => e.stopPropagation()}><Switch on={a.enabled} onChange={(v) => toggle(a, v)} label={a.enabled ? "On" : "Off"} /></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <Sheet open={!!edit} onClose={() => setEdit(null)}>{edit && <RuleForm rule={edit} triggers={data.triggers} actions={data.actions} onDone={() => { setEdit(null); reload(); }} />}</Sheet>
    </>
  );
}

function RuleForm({ rule, triggers, actions, onDone }: { rule: any; triggers: any[]; actions: any[]; onDone: () => void }) {
  const toast = useToast();
  const dialog = useDialog();
  const editing = !!rule.id;
  const cfg = rule.config ?? {};
  const [f, setF] = useState({
    name: rule.name ?? "", trigger: rule.trigger ?? "reservation.created", action: rule.action ?? "create_task",
    title: cfg.title ?? "", detail: cfg.detail ?? "", body: cfg.body ?? "",
    category: cfg.category ?? "front_desk", priority: cfg.priority ?? "normal", severity: cfg.severity ?? "info",
    audiencePermission: cfg.audiencePermission ?? "", dueInHours: cfg.dueInHours ?? "",
  });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const isEvent = triggers.find((t) => t.id === f.trigger)?.kind === "event";
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const config: any = f.action === "create_task"
        ? { title: f.title, detail: f.detail || undefined, category: f.category, priority: f.priority, audiencePermission: f.audiencePermission || undefined, dueInHours: f.dueInHours !== "" ? Number(f.dueInHours) : undefined }
        : { title: f.title, body: f.body || undefined, audiencePermission: f.audiencePermission || undefined, severity: f.severity };
      if (editing) await api("PATCH", `/automations/${rule.id}`, { name: f.name, config });
      else await api("POST", "/automations", { name: f.name, trigger: f.trigger, action: f.action, config });
      onDone();
    } catch (err: any) { toast(err.message, "error"); } finally { setBusy(false); }
  };
  return (
    <form className="sheet-form" onSubmit={save}>
      <h2>{editing ? "Edit automation" : "New automation"}</h2>
      <Field label="Name" wide><input value={f.name} onChange={set("name")} placeholder="e.g. Flag new web bookings" required autoFocus maxLength={120} /></Field>
      <div className="shr-grid">
        <Field label="When (trigger)"><select value={f.trigger} onChange={set("trigger")} disabled={editing}>{triggers.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</select></Field>
        <Field label="Do this (action)"><select value={f.action} onChange={set("action")} disabled={editing}>{actions.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select></Field>
      </div>
      <Field label={f.action === "create_task" ? "Task title" : "Alert title"} wide hint={isEvent ? "You can use {{guest}}, {{confirmation}} and {{room}}." : undefined}>
        <input value={f.title} onChange={set("title")} required maxLength={200} />
      </Field>
      {f.action === "create_task" ? <>
        <Field label="Details (optional)" wide><textarea rows={2} value={f.detail} onChange={set("detail")} maxLength={2000} /></Field>
        <div className="shr-grid">
          <Field label="Category"><select value={f.category} onChange={set("category")}>{CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
          <Field label="Priority"><select value={f.priority} onChange={set("priority")}>{PRIS.map((p) => <option key={p} value={p}>{p}</option>)}</select></Field>
          <Field label="Goes to (permission)" hint="Who sees the task. Default: anyone with Task Center access."><input value={f.audiencePermission} onChange={set("audiencePermission")} placeholder="task.view" /></Field>
          <Field label="Due in (hours, optional)"><input type="number" min={0} max={2160} value={f.dueInHours} onChange={set("dueInHours")} /></Field>
        </div>
      </> : <>
        <Field label="Body (optional)" wide><textarea rows={2} value={f.body} onChange={set("body")} maxLength={2000} /></Field>
        <div className="shr-grid">
          <Field label="Goes to (permission)" hint="Who gets the alert. Default: anyone with dashboard access."><input value={f.audiencePermission} onChange={set("audiencePermission")} placeholder="dashboard.view" /></Field>
          <Field label="Severity"><select value={f.severity} onChange={set("severity")}>{SEV.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        </div>
      </>}
      <div className="action-row" style={{ marginTop: 12 }}>
        <button className="btn primary" disabled={busy || !f.name.trim() || !f.title.trim()}>{busy ? "Saving…" : editing ? "Save" : "Create"}</button>
        {editing && <button type="button" className="btn danger" disabled={busy} onClick={async () => {
          if (!(await dialog.confirm({ title: "Delete this automation?", message: "It stops running. This can't be undone.", ok: "Delete", danger: true }))) return;
          await api("DELETE", `/automations/${rule.id}`).then(onDone).catch((e: any) => toast(e.message, "error"));
        }}>Delete</button>}
      </div>
    </form>
  );
}
