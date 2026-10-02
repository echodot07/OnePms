/**
 * Task Center: the team's shared to-do list. Tasks go to one person or to a
 * whole role; the person a task is on can start and finish it, and task.manage
 * can create, assign and edit any task.
 */
import { useState, type FormEvent } from "react";
import { Plus, Check, Play } from "lucide-react";
import { api } from "../api";
import { Field, Loading, PageHead, Sheet, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const CATS: [string, string][] = [["front_desk", "Front desk"], ["housekeeping", "Housekeeping"], ["maintenance", "Maintenance"], ["manager", "Manager"], ["general", "General"]];
const CAT = Object.fromEntries(CATS);
const PRIS: [string, string][] = [["low", "Low"], ["normal", "Normal"], ["high", "High"], ["urgent", "Urgent"]];
const PRI_PILL: Record<string, string> = { urgent: "red", high: "orange", normal: "", low: "" };
const STATUS: Record<string, string> = { open: "Open", assigned: "Assigned", in_progress: "In progress", done: "Done", cancelled: "Cancelled" };
const due = (d: string | null) => {
  if (!d) return <span className="muted">—</span>;
  const dt = new Date(d), overdue = dt < new Date();
  return <span className={overdue ? "pill red" : ""}>{dt.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>;
};

export function Tasks() {
  const { can, me } = useMe();
  const [scope, setScope] = useState<"all" | "mine">("all");
  const [status, setStatus] = useState<"open" | "done" | "all">("open");
  const [cat, setCat] = useState("");
  const { data, error, reload } = useLoad<any[]>(`/tasks?scope=${scope}&status=${status}${cat ? `&category=${cat}` : ""}`);
  const [edit, setEdit] = useState<any | null>(null);
  const toast = useToast();
  const manage = can("task.manage");

  const move = async (t: any, s: string) => {
    try { await api("PATCH", `/tasks/${t.id}`, { status: s }); reload(); }
    catch (e: any) { toast(e.message, "error"); }
  };

  return (
    <>
      <PageHead eyebrow="Operations" title="Task Center" sub="Shared to-dos for the team. Assign work, set due dates, and track what's done."
        actions={manage && <button className="btn primary" onClick={() => setEdit({})}><Plus size={16} /> New task</button>} />
      <div className="subnav" style={{ alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ display: "inline-flex", gap: 20 }}>{(["all", "mine"] as const).map((v) => <button key={v} className={scope === v ? "active" : ""} onClick={() => setScope(v)}>{v === "all" ? "All tasks" : "Assigned to me"}</button>)}</span>
        <span style={{ display: "inline-flex", gap: 20, paddingLeft: 24, borderLeft: "1px solid var(--border)" }}>{(["open", "done", "all"] as const).map((v) => <button key={v} className={status === v ? "active" : ""} onClick={() => setStatus(v)}>{v === "open" ? "Open" : v === "done" ? "Finished" : "All"}</button>)}</span>
        <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category" style={{ marginLeft: "auto" }}><option value="">All categories</option>{CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      </div>
      <div className="panel">
        {!data ? <Loading error={error} /> : !data.length ? <div className="empty-note">No tasks here.</div> : (
          <SmartTable id="tasks-1"><table className="data-table">
            <thead><tr><th>Task</th><th>Category</th><th>Priority</th><th>Assigned</th><th>Due</th><th>Status</th><th /></tr></thead>
            <tbody>{data.map((t) => {
              const mine = t.assignedUserId === me.user.id;
              const openState = ["open", "assigned", "in_progress"].includes(t.status);
              return (
                <tr key={t.id} className={manage ? "clickable" : ""} onClick={manage ? () => setEdit(t) : undefined}>
                  <td><b>{t.title}</b>{t.detail && <small className="muted" style={{ display: "block" }}>{t.detail}</small>}{t.source === "automation" && <span className="pill" style={{ marginLeft: 4 }}>Auto</span>}</td>
                  <td>{CAT[t.category] ?? t.category}</td>
                  <td><span className={`pill ${PRI_PILL[t.priority]}`}>{t.priority}</span></td>
                  <td>{t.assignedUserId ? (mine ? "Me" : t.assignedName ?? "Assigned") : t.audiencePermission ? <span className="muted">Role</span> : <span className="muted">Anyone</span>}</td>
                  <td>{due(t.dueAt)}</td>
                  <td>{STATUS[t.status] ?? t.status}</td>
                  <td onClick={(e) => e.stopPropagation()}><span className="action-row">
                    {openState && (mine || manage) && t.status !== "in_progress" && <button className="btn sm" onClick={() => move(t, "in_progress")}><Play size={14} /> Start</button>}
                    {openState && (mine || manage) && <button className="btn sm primary" onClick={() => move(t, "done")}><Check size={14} /> Done</button>}
                  </span></td>
                </tr>
              );
            })}</tbody>
          </table></SmartTable>
        )}
      </div>
      <Sheet open={!!edit} onClose={() => setEdit(null)}>{edit && <TaskForm task={edit} onDone={() => { setEdit(null); reload(); }} />}</Sheet>
    </>
  );
}

function TaskForm({ task, onDone }: { task: any; onDone: () => void }) {
  const toast = useToast();
  const editing = !!task.id;
  const assignees = useLoad<any[]>("/tasks/assignees");
  const [f, setF] = useState({
    title: task.title ?? "", detail: task.detail ?? "", category: task.category ?? "general", priority: task.priority ?? "normal",
    assignedUserId: task.assignedUserId ?? "", dueAt: task.dueAt ? new Date(task.dueAt).toISOString().slice(0, 16) : "", status: task.status ?? "open",
  });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body: any = { title: f.title.trim(), detail: f.detail.trim() || null, category: f.category, priority: f.priority,
        assignedUserId: f.assignedUserId || null, dueAt: f.dueAt ? new Date(f.dueAt).toISOString() : null };
      if (editing) { body.status = f.status; await api("PATCH", `/tasks/${task.id}`, body); }
      else await api("POST", "/tasks", body);
      onDone();
    } catch (err: any) { toast(err.message, "error"); } finally { setBusy(false); }
  };
  return (
    <form className="sheet-form" onSubmit={save}>
      <h2>{editing ? "Edit task" : "New task"}</h2>
      <Field label="Task" wide><input value={f.title} onChange={set("title")} placeholder="e.g. Deliver extra towels to 214" required autoFocus maxLength={200} /></Field>
      <Field label="Details (optional)" wide><textarea rows={2} value={f.detail} onChange={set("detail")} maxLength={2000} /></Field>
      <div className="shr-grid">
        <Field label="Category"><select value={f.category} onChange={set("category")}>{CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Priority"><select value={f.priority} onChange={set("priority")}>{PRIS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Assign to" hint="Leave empty to make it available to the whole team.">
          <select value={f.assignedUserId} onChange={set("assignedUserId")}><option value="">Anyone</option>{(assignees.data ?? []).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}</select>
        </Field>
        <Field label="Due (optional)"><input type="datetime-local" value={f.dueAt} onChange={set("dueAt")} /></Field>
        {editing && <Field label="Status"><select value={f.status} onChange={set("status")}>{Object.entries(STATUS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>}
      </div>
      <div className="action-row" style={{ marginTop: 12 }}><button className="btn primary" disabled={busy || !f.title.trim()}>{busy ? "Saving…" : editing ? "Save" : "Create task"}</button></div>
    </form>
  );
}
