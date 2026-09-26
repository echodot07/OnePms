import { useMemo, useState } from "react";
import { api, longDate } from "../api";
import { Field, Loading, PageHead, Sheet, useLoad, useMe, useToast } from "../ui";

interface RackRoom {
  id: string;
  number: string;
  floor: number | null;
  notes: string | null;
  housekeepingStatus: "clean" | "dirty" | "inspected" | "in_progress";
  serviceStatus: "in_service" | "out_of_order" | "out_of_service";
  roomTypeCode: string;
  roomTypeName: string;
  stay: { reservationId: string; status: string; guestName: string; confirmationNumber: string; departureDate: string } | null;
  outOfOrderUntil: string | null;
  outOfOrderReason: string | null;
}

/** Room status colors from the OnePMS design system (background, text, border). */
type Look = { key: string; label: string; color: string; bg: string; text: string };
const LOOKS: Record<string, Look> = {
  occupied: { key: "occupied", label: "Occupied", bg: "#dbeafe", text: "#1e40af", color: "#93c5fd" },
  arriving: { key: "arriving", label: "Reserved", bg: "#fef3c7", text: "#92400e", color: "#fcd34d" },
  clean: { key: "clean", label: "Vacant clean", bg: "#dcfce7", text: "#166534", color: "#86efac" },
  inspected: { key: "inspected", label: "Inspected", bg: "#dcfce7", text: "#166534", color: "#4ade80" },
  dirty: { key: "dirty", label: "Dirty", bg: "#ffedd5", text: "#9a3412", color: "#fdba74" },
  in_progress: { key: "in_progress", label: "Being cleaned", bg: "#ede9fe", text: "#5b21b6", color: "#c4b5fd" },
  ooo: { key: "ooo", label: "Out of order", bg: "#fee2e2", text: "#991b1b", color: "#fca5a5" },
};

function look(r: RackRoom): Look {
  if (r.serviceStatus !== "in_service") return LOOKS.ooo!;
  if (r.stay?.status === "checked_in") return LOOKS.occupied!;
  if (r.stay) return LOOKS.arriving!;
  return LOOKS[r.housekeepingStatus]!;
}

const HK_LABEL = { clean: "Clean", dirty: "Dirty", inspected: "Inspected", in_progress: "Being cleaned" } as const;

export function RoomRack() {
  const { data, error, reload } = useLoad<{ businessDate: string; rooms: RackRoom[] }>("/room-rack");
  const [filter, setFilter] = useState<string>("all");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [openId, setOpenId] = useState<string | null>(null);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    data?.rooms.forEach((r) => { const k = look(r).key; c[k] = (c[k] ?? 0) + 1; });
    return c;
  }, [data]);

  if (!data) return <Loading error={error} />;
  const types = [...new Set(data.rooms.map((r) => r.roomTypeCode))];
  const rooms = data.rooms.filter((r) => (filter === "all" || look(r).key === filter) && (typeFilter === "all" || r.roomTypeCode === typeFilter));
  const open = data.rooms.find((r) => r.id === openId) ?? null;
  const sellable = data.rooms.filter((r) => r.serviceStatus === "in_service").length;

  return (
    <>
      <PageHead eyebrow={longDate(data.businessDate)} title="Room Rack"
        sub={`${data.rooms.length} rooms · ${sellable} sellable · ${counts.occupied ?? 0} occupied`} />
      <div className="room-toolbar">
        <div className="subnav" style={{ margin: 0 }}>
          <button className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>All {data.rooms.length}</button>
          {Object.values(LOOKS).filter((l) => counts[l.key]).map((l) => (
            <button key={l.key} className={filter === l.key ? "active" : ""} onClick={() => setFilter(l.key)}>{l.label} {counts[l.key]}</button>
          ))}
        </div>
        <select className="select-sm" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} aria-label="Room type">
          <option value="all">All room types</option>
          {types.map((t) => <option key={t}>{t}</option>)}
        </select>
      </div>
      <div className="legend" style={{ marginBottom: 14 }}>
        {Object.values(LOOKS).map((l) => <span key={l.key}><i className="dot" style={{ background: l.color }} />{l.label}</span>)}
      </div>
      <div className="room-grid">
        {rooms.map((r) => {
          const l = look(r);
          return (
            <button key={r.id} className="room" style={{ ["--rbg" as any]: l.bg, ["--rtext" as any]: l.text, ["--rborder" as any]: l.color }} onClick={() => setOpenId(r.id)}>
              <b>{r.number}</b> <small className="rtype">{r.roomTypeCode}</small>
              <span className="rstatus">{l.label}{l.key === "occupied" || l.key === "arriving" ? ` · ${HK_LABEL[r.housekeepingStatus]}` : ""}</span>
              {r.stay && <span className="rguest">{r.stay.guestName}</span>}
            </button>
          );
        })}
        {!rooms.length && <div className="empty-note" style={{ gridColumn: "1/-1" }}>No rooms match this filter.</div>}
      </div>
      <Sheet open={!!open} onClose={() => setOpenId(null)}>
        {open && <RoomSheet room={open} onChanged={reload} />}
      </Sheet>
    </>
  );
}

function RoomSheet({ room, onChanged }: { room: RackRoom; onChanged: () => void }) {
  const { me, can } = useMe();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const tomorrow = (() => { const t = new Date(me.businessDate + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); })();
  const [until, setUntil] = useState(tomorrow);
  const [busy, setBusy] = useState(false);
  const history = useLoad<any[]>(`/rooms/${room.id}/history`, [room.housekeepingStatus, room.serviceStatus]);

  const change = async (body: object, msg: string) => {
    setBusy(true);
    try {
      await api("PATCH", `/rooms/${room.id}/status`, body);
      toast(msg);
      setReason("");
      onChanged();
    } catch (e: any) {
      toast(e.message, "error");
    } finally {
      setBusy(false);
    }
  };

  const l = look(room);
  const ooo = room.serviceStatus !== "in_service";

  return (
    <>
      <div className="sheet-top">
        <span className="pill" style={{ background: "color-mix(in srgb, " + l.color + " 15%, var(--surface))" }}>{l.label}</span>
      </div>
      <h2>Room {room.number}</h2>
      <p className="muted" style={{ marginTop: 0 }}>{room.roomTypeName} ({room.roomTypeCode}){room.floor ? ` · Floor ${room.floor}` : ""}</p>

      {room.stay && (
        <a className="info-box link-box" href={`#/reservations/${room.stay.reservationId}`}>
          <b>{room.stay.guestName}</b> {room.stay.status === "confirmed" && <span className="pill">Arriving</span>}<br />
          Conf. {room.stay.confirmationNumber} · departs {room.stay.departureDate} →
        </a>
      )}

      <h3 className="sheet-h">Cleaning status</h3>
      <div className="seg">
        {(["dirty", "in_progress", "clean", "inspected"] as const).map((s) => (
          <button key={s} disabled={busy || !can("housekeeping.update") || room.housekeepingStatus === s}
            className={room.housekeepingStatus === s ? "active" : ""}
            onClick={() => change({ housekeepingStatus: s }, `Room ${room.number} marked ${HK_LABEL[s].toLowerCase()}`)}>
            {HK_LABEL[s]}
          </button>
        ))}
      </div>

      <h3 className="sheet-h">Service</h3>
      {ooo && room.outOfOrderUntil && <div className="info-box">Out of order until <b>{room.outOfOrderUntil}</b>{room.outOfOrderReason && <> · {room.outOfOrderReason}</>}</div>}
      {can("room.block") ? (
        ooo ? (
          <button className="btn block" disabled={busy} onClick={() => change({ serviceStatus: "in_service" }, `Room ${room.number} back in service (marked dirty)`)}>
            Put back in service now
          </button>
        ) : (
          <>
            <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. AC not cooling" /></Field>
            <Field label="Back in service on" hint="The room can't be sold until then. For repairs, a Maintenance work order tracks the fix too.">
              <input type="date" value={until} min={tomorrow} onChange={(e) => setUntil(e.target.value)} />
            </Field>
            <button className="btn block danger" style={{ marginTop: 8 }} disabled={busy || !reason.trim() || !until}
              onClick={() => change({ serviceStatus: "out_of_order", reason, until }, `Room ${room.number} out of order until ${until}`)}>
              Take out of order
            </button>
          </>
        )
      ) : <p className="muted">{ooo ? "Out of order" : "In service"}</p>}

      <h3 className="sheet-h">Recent changes</h3>
      {!history.data ? <p className="muted">Loading…</p> : !history.data.length ? <p className="muted">No changes yet.</p> : (
        <ul className="history">
          {history.data.map((h) => (
            <li key={h.id}>
              <b>{h.housekeepingStatus ? HK_LABEL[h.housekeepingStatus as keyof typeof HK_LABEL] : h.serviceStatus === "in_service" ? "Back in service" : "Out of order"}</b>
              {h.reason && <> · {h.reason}</>}
              <small>{new Date(h.createdAt).toLocaleString()} · {h.by ?? "System"}</small>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
