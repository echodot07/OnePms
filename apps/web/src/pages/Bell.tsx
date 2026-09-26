import { useEffect, useState } from "react";
import { Bell as BellIcon } from "lucide-react";
import { api } from "../api";
import { useLoad } from "../ui";

/** Top-bar alerts (e.g. automatic close day results). Checks every minute. */
export function Bell() {
  const { data, reload } = useLoad<{ unread: number; rows: any[] }>("/notifications");
  const [open, setOpen] = useState(false);
  useEffect(() => { const t = setInterval(reload, 60_000); return () => clearInterval(t); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const read = async (id: string, link?: string | null) => {
    await api("POST", `/notifications/${id}/read`, {}).catch(() => {});
    reload();
    if (link) { window.location.hash = link; setOpen(false); }
  };

  return (
    <div style={{ position: "relative" }}>
      <button className="icon-btn" aria-label="Alerts" onClick={() => setOpen((v) => !v)}>
        <BellIcon size={18} />{data?.unread ? <span className="bell-count">{data.unread}</span> : null}
      </button>
      {open && (
        <div className="menu-pop bell-pop" onMouseLeave={() => setOpen(false)}>
          <div className="row-between"><b>Alerts</b>{!!data?.unread && <button className="btn sm" onClick={() => api("POST", "/notifications/read-all", {}).then(reload)}>Mark all read</button>}</div>
          {!data?.rows.length && <small>No alerts.</small>}
          {data?.rows.map((n) => (
            <button key={n.id} className={`bell-item ${n.readAt ? "read" : ""} sev-${n.severity}`} onClick={() => read(n.id, n.linkPath)}>
              <b>{n.title}</b>{n.body && <small>{n.body}</small>}<small className="muted">{new Date(n.createdAt).toLocaleString()}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
