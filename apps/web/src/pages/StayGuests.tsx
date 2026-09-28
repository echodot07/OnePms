/**
 * Guests tab on a reservation: who is staying (booker + additional guests),
 * each with a desk photo and whether an ID is on file. "Add guest" scans the
 * ID (same scan and review as everywhere), then takes a photo.
 */
import { useEffect, useRef, useState } from "react";
import { Camera, IdCard, RotateCcw, UserPlus, UserX } from "lucide-react";
import { api } from "../api";
import { Loading, Sheet, useDialog, useLoad, useMe, useToast } from "../ui";
import { ScanIdSheet, type ApprovedId } from "./FrontDesk";

export function StayGuests({ reservationId, canAdd, onChanged }: { reservationId: string; canAdd: boolean; onChanged?: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const list = useLoad<any>(`/reservations/${reservationId}/guests`);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanned, setScanned] = useState<ApprovedId | null>(null);
  const [photoFor, setPhotoFor] = useState<{ guestId: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [v, setV] = useState(0); // new photo → reload the pictures
  if (!list.data) return <Loading error={list.error} />;
  const { guests, inRoom, booked } = list.data;
  const current = guests.filter((g: any) => !g.removedAt);
  const removed = guests.filter((g: any) => g.removedAt);
  const over = inRoom > booked.adults + booked.children;
  const refresh = () => { list.reload(); setV((x) => x + 1); onChanged?.(); };

  const add = async (photoDataUrl: string | null) => {
    if (!scanned) return;
    setBusy(true);
    try {
      await api("POST", `/reservations/${reservationId}/guests`, { idScanId: scanned.scanId, fields: scanned.fields, photoDataUrl, acknowledgeWarnings: true });
      toast(`${scanned.fields.firstName ?? "Guest"} ${scanned.fields.lastName ?? ""} added`);
      setScanned(null); refresh();
    } catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  const savePhoto = async (dataUrl: string | null) => {
    if (!photoFor || !dataUrl) { setPhotoFor(null); return; }
    setBusy(true);
    try { await api("POST", `/guests/${photoFor.guestId}/photo`, { dataUrl }); toast("Photo saved"); setPhotoFor(null); refresh(); }
    catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  const remove = async (g: any) => {
    const reason = await dialog.ask({ title: `Remove ${g.firstName} ${g.lastName}?`, message: "They're taken off this reservation. The record and reason stay in the change log.", ok: "Remove", danger: true, input: { label: "Reason", placeholder: "e.g. left early, wrong person" } });
    if (!reason) return;
    try { await api("POST", `/reservations/${reservationId}/guests/${g.id}/remove`, { reason }); toast("Guest removed"); refresh(); }
    catch (e: any) { toast(e.message, "error"); }
  };

  return (
    <div className="panel res-panel">
      <div className="panel-head">
        <div><h2>Guests in the room ({inRoom})</h2><span>Booked for {booked.adults} adult{booked.adults === 1 ? "" : "s"}{booked.children ? ` + ${booked.children} child${booked.children === 1 ? "" : "ren"}` : ""}</span></div>
        {canAdd && can("guest.id_scan") && <button className="btn primary sm" onClick={() => setScanOpen(true)}><UserPlus size={16} /> Add guest</button>}
      </div>
      {over && <div className="info-box warn-box" style={{ margin: "0 16px 12px" }}>{inRoom} people are on this reservation but it's booked for {booked.adults + booked.children}. Update the adults/children on Details if an extra-person charge applies.</div>}
      <div className="stay-guests">
        {current.map((g: any) => (
          <div key={g.id ?? "primary"} className="stay-guest">
            {g.hasPhoto ? <img src={`/api/guests/${g.guestId}/photo?v=${v}`} alt={`${g.firstName} ${g.lastName}`} /> : <div className="stay-avatar">{(g.firstName[0] ?? "") + (g.lastName[0] ?? "")}</div>}
            <div className="stay-info">
              <b><a href={`#/guests/${g.guestId}`}>{g.firstName} {g.lastName}</a></b>
              <small>{g.primary ? "Booked guest" : `Added ${new Date(g.addedAt).toLocaleString("en-US", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })}${g.addedBy ? ` by ${g.addedBy}` : ""}`}</small>
              <span className="stay-tags">
                {g.idOnFile ? <span className="pill green"><IdCard size={12} /> ID on file</span> : <span className="pill orange">No ID</span>}
                {g.isDoNotRent && <span className="pill red">Do not rent</span>}
              </span>
            </div>
            <div className="stay-actions">
              {can("guest.edit") && <button className="btn sm" onClick={() => setPhotoFor({ guestId: g.guestId, name: `${g.firstName} ${g.lastName}` })}><Camera size={14} /> {g.hasPhoto ? "Retake photo" : "Take photo"}</button>}
              {!g.primary && can("reservation.modify") && <button className="btn sm" onClick={() => remove(g)}><UserX size={14} /> Remove</button>}
            </div>
          </div>
        ))}
      </div>
      {removed.length > 0 && <p className="muted" style={{ margin: "4px 16px 16px" }}>Removed: {removed.map((g: any) => `${g.firstName} ${g.lastName} (${g.removeReason})`).join(" · ")}</p>}

      <ScanIdSheet open={scanOpen} onClose={() => setScanOpen(false)} reservationId={reservationId} mode="fill" onApproved={(x) => setScanned(x)} />
      <Sheet open={!!scanned} onClose={() => setScanned(null)}>
        {scanned && <PhotoStep title={`Photo of ${scanned.fields.firstName ?? ""} ${scanned.fields.lastName ?? ""}`} busy={busy} okLabel="Add guest" skipLabel="Add without photo" onDone={add} />}
      </Sheet>
      <Sheet open={!!photoFor} onClose={() => setPhotoFor(null)}>
        {photoFor && <PhotoStep title={`Photo of ${photoFor.name}`} busy={busy} okLabel="Save photo" onDone={savePhoto} />}
      </Sheet>
    </div>
  );
}

/**
 * Takes a photo with this computer's camera (or, on a phone or without a
 * camera, from a picture file). The picture is shrunk to 640 px wide.
 */
function PhotoStep({ title, busy, okLabel, skipLabel, onDone }: { title: string; busy: boolean; okLabel: string; skipLabel?: string; onDone: (dataUrl: string | null) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [shot, setShot] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (shot) return;
    let s: MediaStream | null = null;
    let alive = true;
    if (!navigator.mediaDevices?.getUserMedia) { setError("This browser can't use the camera here (it needs https or this computer). Choose a picture instead."); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 1280 } }, audio: false })
      .then((m) => { if (!alive) { m.getTracks().forEach((t) => t.stop()); return; } s = m; setStream(m); if (video.current) video.current.srcObject = m; })
      .catch((e) => setError(e?.name === "NotAllowedError" ? "Camera permission was refused. Allow the camera in the browser, or choose a picture instead." : "No camera found. Choose a picture instead."));
    return () => { alive = false; s?.getTracks().forEach((t) => t.stop()); setStream(null); };
  }, [shot]);
  const shrink = (src: CanvasImageSource, w: number, h: number) => {
    const scale = Math.min(1, 640 / w);
    const c = document.createElement("canvas");
    c.width = Math.round(w * scale); c.height = Math.round(h * scale);
    c.getContext("2d")!.drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.85);
  };
  const take = () => { const v = video.current; if (v && v.videoWidth) setShot(shrink(v, v.videoWidth, v.videoHeight)); };
  const fromFile = (f: File | undefined) => {
    if (!f) return;
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => { setShot(shrink(img, img.naturalWidth, img.naturalHeight)); URL.revokeObjectURL(url); };
    img.onerror = () => setError("That file isn't a picture.");
    img.src = url;
  };
  return (
    <div className="sheet-form photo-step">
      <h2><Camera size={20} /> {title}</h2>
      <div className="photo-frame">
        {shot ? <img src={shot} alt="Photo taken" /> : error ? <div className="info-box">{error}</div> : <video ref={video} autoPlay playsInline muted />}
      </div>
      <div className="action-row">
        {!shot && !error && <button type="button" className="btn primary" disabled={!stream} onClick={take}><Camera size={16} /> Take photo</button>}
        {shot && <button type="button" className="btn primary" disabled={busy} onClick={() => onDone(shot)}>{busy ? "Saving…" : okLabel}</button>}
        {shot && <button type="button" className="btn" disabled={busy} onClick={() => setShot(null)}><RotateCcw size={16} /> Retake</button>}
        {!shot && <label className="btn">Choose picture<input type="file" accept="image/*" capture="user" hidden onChange={(e) => fromFile(e.target.files?.[0])} /></label>}
        {skipLabel && <button type="button" className="btn" disabled={busy} onClick={() => onDone(null)}>{skipLabel}</button>}
      </div>
    </div>
  );
}
