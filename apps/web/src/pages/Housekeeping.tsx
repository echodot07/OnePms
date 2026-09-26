import { useState } from "react";
import { Plus, RotateCw } from "lucide-react";
import { api, longDate } from "../api";
import { Loading, PageHead, useDialog, useLoad, useMe, useToast } from "../ui";

const OCC: Record<string, { label: string; cls: string }> = {
  vacant: { label: "Vacant", cls: "" },
  stayover: { label: "Stayover", cls: "blue" },
  due_out: { label: "Due out", cls: "orange" },
  departed: { label: "Checked out", cls: "orange" },
  arriving: { label: "Arriving", cls: "violet" },
};
const HK: Record<string, { label: string; cls: string }> = {
  dirty: { label: "Dirty", cls: "orange" }, in_progress: { label: "Cleaning", cls: "orange" },
  clean: { label: "Clean", cls: "green" }, inspected: { label: "Inspected", cls: "green" },
};
const TASK: Record<string, string> = { checkout_clean: "Checkout clean", stayover: "Stayover", deep_clean: "Deep clean", touch_up: "Touch-up", linen_change: "Linen change" };

export function Housekeeping() {
  const { me, can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const { data, error, reload } = useLoad<any>("/housekeeping");
  // Housekeepers start on their own rooms; front desk and managers on the full to-do list.
  const [filter, setFilter] = useState<"todo" | "mine" | "all" | "dirty">(can("folio.view") ? "todo" : "mine");
  const [busy, setBusy] = useState<string | null>(null);

  if (!data) return <Loading error={error} />;

  const run = async (key: string, method: string, path: string, body: object, msg: string) => {
    setBusy(key);
    try { await api(method, path, body); toast(msg); reload(); }
    catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(null); }
  };

  const rooms = data.rooms.filter((r: any) => {
    if (filter === "mine") return r.tasks.some((t: any) => t.assignedTo === me.user.id);
    if (filter === "dirty") return r.housekeepingStatus === "dirty" || r.housekeepingStatus === "in_progress";
    // To do: cleaning not finished, or finished and waiting for inspection.
    if (filter === "todo") return r.tasks.some((t: any) => t.status !== "done" || r.housekeepingStatus === "clean");
    return true;
  });
  const counts = {
    dirty: data.rooms.filter((r: any) => r.housekeepingStatus === "dirty").length,
    cleaning: data.rooms.filter((r: any) => r.housekeepingStatus === "in_progress").length,
    clean: data.rooms.filter((r: any) => r.housekeepingStatus === "clean").length,
    inspected: data.rooms.filter((r: any) => r.housekeepingStatus === "inspected").length,
  };

  return (
    <>
      <PageHead eyebrow={longDate(data.date)} title="Housekeeping"
        sub={`${counts.dirty} dirty · ${counts.cleaning} being cleaned · ${counts.clean} clean · ${counts.inspected} inspected · stayover clean every ${data.stayoverServiceDays} night${data.stayoverServiceDays === 1 ? "" : "s"}`}
        actions={can("housekeeping.update") && <button className="btn primary" disabled={!!busy} onClick={() => run("gen", "POST", "/housekeeping/generate", {}, "Today's list is ready")}><RotateCw size={16} /> Build today's list</button>} />
      <div className="subnav">
        {([["todo", "To do"], ["mine", "My rooms"], ["dirty", "Dirty"], ["all", "All rooms"]] as const).map(([k, l]) =>
          <button key={k} className={filter === k ? "active" : ""} onClick={() => setFilter(k)}>{l}</button>)}
      </div>
      {!rooms.length && <div className="panel"><div className="empty-note">{filter === "mine" ? "No rooms assigned to you yet." : "Nothing to do here. Press “Build today's list” to add checkouts and stayovers."}</div></div>}
      <div className="hk-grid">
        {rooms.map((r: any) => {
          const occ = OCC[r.occupancy] ?? OCC.vacant!;
          const hk = HK[r.housekeepingStatus] ?? HK.dirty!;
          return (
            <div key={r.id} className={`hk-card ${r.serviceStatus !== "in_service" ? "ooo" : ""}`}>
              <div className="row-between">
                <div><b className="hk-room">{r.number}</b> <small className="muted">{r.roomTypeCode}</small></div>
                <span className={`pill ${hk.cls}`}>{r.serviceStatus !== "in_service" ? "Out of order" : hk.label}</span>
              </div>
              <div className="hk-occ"><span className={`pill ${occ.cls}`}>{occ.label}</span> {r.guest && <small>{r.guest}</small>}
                {r.arrivingGuest && <small className="muted"> · then {r.arrivingGuest} arrives</small>}</div>
              {r.tasks.length === 0 && can("housekeeping.update") && r.serviceStatus === "in_service" && (
                <button className="btn sm" disabled={!!busy} onClick={() => run(r.id, "POST", "/housekeeping/tasks", { roomId: r.id, taskType: r.occupancy === "stayover" ? "stayover" : "checkout_clean" }, `Task added for ${r.number}`)}><Plus size={16} /> Add task</button>
              )}
              {r.tasks.map((t: any) => (
                <div key={t.id} className="hk-task">
                  <div className="row-between"><b>{TASK[t.taskType] ?? t.taskType}</b><small className="muted">{t.status.replace("_", " ")}</small></div>
                  {t.notes && <small className="warn">{t.notes}</small>}
                  {can("housekeeping.update") && (
                    <select className="select-sm" value={t.assignedTo ?? ""} disabled={!!busy}
                      onChange={(e) => run(t.id, "PATCH", `/housekeeping/tasks/${t.id}`, { assignedTo: e.target.value || null }, e.target.value ? "Assigned" : "Unassigned")}>
                      <option value="">Not assigned</option>
                      {data.housekeepers.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}
                    </select>
                  )}
                  <div className="action-row">
                    {(t.status === "open" || t.status === "assigned") && <button className="btn sm" disabled={!!busy} onClick={() => run(t.id, "PATCH", `/housekeeping/tasks/${t.id}`, { status: "in_progress" }, `Started ${r.number}`)}>▶ Start</button>}
                    {t.status !== "done" && <button className="btn sm primary" disabled={!!busy} onClick={() => run(t.id, "PATCH", `/housekeeping/tasks/${t.id}`, { status: "done" }, `${r.number} is clean`)}>✓ Done</button>}
                    {t.status === "done" && r.housekeepingStatus === "clean" && can("housekeeping.inspect") && <>
                      <button className="btn sm primary" disabled={!!busy} onClick={() => run(t.id, "POST", `/housekeeping/tasks/${t.id}/inspect`, { passed: true }, `${r.number} inspected`)}>Pass</button>
                      <button className="btn sm danger" disabled={!!busy} onClick={async () => { const n = await dialog.ask({ title: `Send room ${r.number} back?`, message: "The room goes back to dirty for another clean.", ok: "Send back", danger: true, input: { label: "What needs fixing?", multiline: true, placeholder: "e.g. Bathroom mirror, missing towels" } }); if (n) run(t.id, "POST", `/housekeeping/tasks/${t.id}/inspect`, { passed: false, notes: n }, `${r.number} sent back`); }}>Fail</button>
                    </>}
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
