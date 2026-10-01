/**
 * Front-desk hardware flows used from reservations, walk-ins and guest
 * profiles: the station this computer is, Scan ID (scanner, phone or by
 * hand) with employee review, room keys, and guest signatures.
 *
 * Anything produced by a simulator is marked with the Test mode badge.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, CreditCard, FileSignature, IdCard, KeyRound, Monitor, Smartphone, TriangleAlert } from "lucide-react";
import { IdCamera, liveCameraOk, type Confirmed, type DecodeReply } from "./IdCamera";
import { api, currentStation, setCurrentStation } from "../api";
import { Loading, Sheet, useDialog, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

// ================================================================ Station
export interface StationSummary {
  id: string; code: string; name: string;
  terminal: DeviceBrief | null; idScanner: DeviceBrief | null; signaturePad: DeviceBrief | null; keyEncoder: DeviceBrief | null; printer: DeviceBrief | null;
}
interface DeviceBrief { id: string; name: string; adapter: string; testMode: boolean; status: string; label: string }

/** The station this computer is set to, and what hardware it has. */
export function useStation() {
  const [id, setId] = useState<string | null>(currentStation());
  useEffect(() => {
    const h = () => setId(currentStation());
    window.addEventListener("onepms-station", h);
    return () => window.removeEventListener("onepms-station", h);
  }, []);
  const summary = useLoad<StationSummary>(id ? `/stations/${id}/summary` : null, [id]);
  // A station that was deleted or belongs to another hotel: forget it.
  useEffect(() => { if (summary.error && id) setCurrentStation(null); }, [summary.error, id]);
  return { id, station: id ? summary.data : null, loading: !!id && !summary.data && !summary.error, reload: summary.reload };
}

/** Prints a server-rendered page (document, folio, receipt) without leaving the screen. */
export function printUrl(url: string) {
  const f = document.createElement("iframe");
  f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  f.src = url;
  f.onload = () => { f.contentWindow?.focus(); f.contentWindow?.print(); setTimeout(() => f.remove(), 60_000); };
  document.body.appendChild(f);
}

export function TestBadge({ children = "Test mode", title }: { children?: ReactNode; title?: string }) {
  return <span className="test-badge" title={title ?? "Simulated. No real hardware, card or lock was used."}>{children}</span>;
}

/** Top-bar picker: which front-desk station is this computer? */
export function StationPicker() {
  const { id, station } = useStation();
  const list = useLoad<{ stations: any[] }>("/stations");
  const [open, setOpen] = useState(false);
  const anyTest = station && [station.terminal, station.idScanner, station.signaturePad, station.keyEncoder].some((d) => d?.testMode);
  return (
    <div style={{ position: "relative" }}>
      <button className="station-btn" onClick={() => setOpen((v) => !v)} title="Front-desk station for this computer">
        <Monitor size={16} /> {station ? station.code : <span className="station-name">No station</span>}{anyTest && <TestBadge>Test</TestBadge>}
      </button>
      {open && (
        <div className="menu-pop station-pop" onMouseLeave={() => setOpen(false)}>
          <b>This computer is</b>
          <small>Card payments, ID scans, keys and signatures use this station's devices.</small>
          {(list.data?.stations ?? []).filter((s) => s.isActive).map((s) => (
            <button key={s.id} className={s.id === id ? "active" : ""} onClick={() => { setCurrentStation(s.id); setOpen(false); }}>
              {s.name} <small>{s.devices.length} device{s.devices.length === 1 ? "" : "s"}</small>
            </button>
          ))}
          <button onClick={() => { setCurrentStation(null); setOpen(false); }}>Not a front-desk station</button>
          {station && (
            <div className="station-devs">
              {([["Payment terminal", station.terminal], ["ID scanner", station.idScanner], ["Signature pad", station.signaturePad], ["Key encoder", station.keyEncoder], ["Printer", station.printer]] as const).map(([k, d]) => (
                <div key={k}><span>{k}</span><b>{d ? d.name : "None"}</b>{d?.testMode && <TestBadge>Test</TestBadge>}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ================================================================ Signature pad (touch, mouse or pen)
export function SignaturePad({ onChange, height = 170 }: { onChange: (dataUrl: string | null) => void; height?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const ink = useRef(0);
  useEffect(() => {
    const c = ref.current!;
    const ratio = window.devicePixelRatio || 1;
    c.width = c.offsetWidth * ratio;
    c.height = height * ratio;
    const g = c.getContext("2d")!;
    g.scale(ratio, ratio);
    g.lineWidth = 2.2; g.lineCap = "round"; g.lineJoin = "round"; g.strokeStyle = "#111";
  }, [height]);
  const pos = (e: React.PointerEvent) => { const r = ref.current!.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top] as const; };
  const clear = () => {
    const c = ref.current!;
    c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
    ink.current = 0;
    onChange(null);
  };
  return (
    <div className="sig-pad">
      <canvas ref={ref} style={{ height }} aria-label="Sign here"
        onPointerDown={(e) => { drawing.current = true; ref.current!.setPointerCapture(e.pointerId); const g = ref.current!.getContext("2d")!; const [x, y] = pos(e); g.beginPath(); g.moveTo(x, y); }}
        onPointerMove={(e) => { if (!drawing.current) return; const g = ref.current!.getContext("2d")!; const [x, y] = pos(e); g.lineTo(x, y); g.stroke(); ink.current++; }}
        onPointerUp={() => {
          drawing.current = false;
          if (ink.current < 12) return;
          // White background so the PDF shows the signature on paper.
          const c = ref.current!, out = document.createElement("canvas");
          out.width = c.width; out.height = c.height;
          const g = out.getContext("2d")!; g.fillStyle = "#fff"; g.fillRect(0, 0, out.width, out.height); g.drawImage(c, 0, 0);
          onChange(out.toDataURL("image/png"));
        }} />
      <div className="sig-pad-foot"><span>Sign above</span><button type="button" className="btn sm" onClick={clear}>Clear</button></div>
    </div>
  );
}

// ================================================================ Secure phone link
export function PhoneLink({ purpose, reservationId, guestId, templateId, onDone }: {
  purpose: "id_scan" | "signature"; reservationId?: string | null; guestId?: string | null; templateId?: string; onDone: (resultId: string) => void;
}) {
  const { id: stationId } = useStation();
  const [link, setLink] = useState<{ id: string; url: string; expiresAt: string; qrSvg: string; reachable: boolean } | null>(null);
  const [status, setStatus] = useState("waiting");
  const [phase, setPhase] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const create = useCallback(async () => {
    setErr(null); setStatus("waiting"); setPhase(null);
    try { setLink(await api("POST", "/capture-sessions", { purpose, reservationId: reservationId ?? null, guestId: guestId ?? null, stationId, templateId })); }
    catch (e: any) { setErr(e.message); }
  }, [purpose, reservationId, guestId, stationId, templateId]);
  useEffect(() => { create(); }, [create]);
  // The server pushes changes the moment the phone connects, scans or sends; polling only if that connection drops.
  useEffect(() => {
    if (!link || status !== "waiting") return;
    let finished = false;
    const apply = (s: { status: string; resultId: string | null; phase?: string | null }) => {
      if (finished) return;
      setPhase(s.phase ?? null);
      if (s.status !== "waiting") { finished = true; setStatus(s.status); if (s.status === "used" && s.resultId) onDone(s.resultId); }
    };
    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/capture-sessions/${link.id}/events`);
      es.onmessage = (e) => { try { apply(JSON.parse(e.data)); } catch { /* ignore */ } };
    } catch { es = null; }
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(async () => {
      if (es && es.readyState === EventSource.OPEN) return;
      try { apply(await api("GET", `/capture-sessions/${link.id}`)); } catch { /* keep trying */ }
    }, 3000);
    return () => { finished = true; es?.close(); clearInterval(tick); clearInterval(poll); };
  }, [link, status, onDone]);
  useEffect(() => () => { if (link && status === "waiting") void api("POST", `/capture-sessions/${link.id}/cancel`, {}).catch(() => {}); }, [link, status]);
  if (err) return <div className="form-error">{err}</div>;
  if (!link) return <Loading />;
  const left = Math.max(0, Math.round((Date.parse(link.expiresAt) - now) / 1000));
  return (
    <div className="phone-link">
      <div className="qr" dangerouslySetInnerHTML={{ __html: link.qrSvg }} />
      <div>
        <b>{purpose === "id_scan" ? "Scan with the staff phone" : "Scan with the guest's phone"}</b>
        <p className="muted">The link works once and only for this {purpose === "id_scan" ? "check-in" : "document"}. {status === "waiting" ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}.` : ""}</p>
        {!link.reachable && <div className="info-box warn-box">This server address ({new URL(link.url).host}) only works on this computer. A phone can't open it. Set <code>PUBLIC_URL</code> to the hotel's network or internet address.</div>}
        <input className="search-sm" readOnly value={link.url} onFocus={(e) => e.target.select()} style={{ width: "100%" }} />
        <p className={`hint ${phase ? "live-phase" : ""}`}>{status === "waiting" ? (phase === "scanning" ? "Phone connected · scanning…" : phase === "connected" ? "Phone connected" : "Waiting for phone…") : status === "used" ? "✓ Received" : status === "received" ? "Saving…" : status === "expired" ? "Expired." : status === "cancelled" ? "Cancelled." : status}</p>
        {(status === "expired" || status === "cancelled") && <button className="btn sm" onClick={create}>New link</button>}
      </div>
    </div>
  );
}

// ================================================================ Scan ID
const ID_FIELDS: [key: string, label: string, type?: string][] = [
  ["firstName", "First name"], ["middleName", "Middle name"], ["lastName", "Last name"], ["dateOfBirth", "Date of birth", "date"],
  ["address", "Address"], ["city", "City"], ["region", "State"], ["postalCode", "ZIP"], ["country", "Country"],
  ["idType", "ID type"], ["idNumber", "ID number"], ["issuingRegion", "Issued by (state)"], ["issuedOn", "Issued", "date"], ["expiresOn", "Expires", "date"],
];

export type ApprovedId = { scanId: string; fields: Record<string, string | null> };

/**
 * mode "attach": approve onto the reservation's guest (or guestId).
 * mode "fill": for a new walk-in; returns the reviewed details so the form
 * can be filled, and the scan is approved after the reservation is saved.
 */
export function ScanIdSheet({ open, onClose, reservationId, guestId, mode = "attach", onApproved }: {
  open: boolean; onClose: () => void; reservationId?: string | null; guestId?: string | null; mode?: "attach" | "fill"; onApproved: (r: ApprovedId) => void;
}) {
  return (
    <Sheet open={open} onClose={onClose} wide>
      {open && <ScanId reservationId={reservationId ?? null} guestId={guestId ?? null} mode={mode} onApproved={(r) => { onApproved(r); onClose(); }} />}
    </Sheet>
  );
}

type ScanWay = "scanner" | "phone" | "camera" | "manual" | "sample";

function ScanId({ reservationId, guestId, mode, onApproved }: { reservationId: string | null; guestId: string | null; mode: "attach" | "fill"; onApproved: (r: ApprovedId) => void }) {
  const { station, loading } = useStation();
  const { data: opts } = useLoad<{ enabled: boolean; phone: boolean; camera: boolean; usb: boolean; storeIdImage: boolean }>("/id-scans/options");
  const toast = useToast();
  // Start with the station's scanner; never open a phone link or camera until staff choose it.
  const [how, setHow] = useState<ScanWay | null>(null);
  useEffect(() => {
    if (how !== null || loading || !opts) return;
    setHow(!opts.enabled ? "manual" : station?.idScanner ? (station.idScanner.testMode ? "sample" : opts.usb ? "scanner" : "manual") : opts.phone ? "phone" : "manual");
  }, [how, loading, station, opts]);
  const [scan, setScan] = useState<any>(null);
  const [received, setReceived] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (body: object, auto = false) => {
    setBusy(true);
    try { setScan(await api("POST", "/id-scans", { reservationId, guestId, stationId: station?.id ?? null, ...body })); setReceived(auto); }
    catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  const fromPhone = useCallback(async (id: string) => { setScan(await api("GET", `/id-scans/${id}`)); setReceived(true); }, []);
  const deskDecode = useCallback((body: { imageDataUrl?: string; raw?: string }) => api<DecodeReply>("POST", "/id-scans/decode", body), []);
  const fromCamera = useCallback((c: Confirmed) => {
    void submit({ source: "camera", raw: c.reply.raw!, scanInfo: c.info, ...(opts?.storeIdImage && c.fullFrame ? { imageDataUrl: c.fullFrame } : {}) }, true);
  }, [opts, reservationId, guestId, station]); // eslint-disable-line react-hooks/exhaustive-deps

  if (scan) return <ScanReview scan={scan} mode={mode} received={received} onApproved={onApproved} onRescan={() => { setScan(null); setReceived(false); }} />;
  if (how === "camera" && !busy) return <IdCamera kind="barcode" facing="user" title="Hold the back of the ID up to this computer's camera" decode={deskDecode} onConfirmed={fromCamera} onCancel={() => setHow("manual")} onManual={() => setHow("manual")} />;
  const scanner = station?.idScanner;
  const ways: [ScanWay, string, boolean][] = [
    ["phone", "Scan with phone", !!opts?.phone], ["camera", "This computer's camera", !!opts?.camera && liveCameraOk()],
    ["scanner", "USB / PDF417 scanner", !!opts?.usb], ["manual", "Enter manually", true], ["sample", "Sample ID", true],
  ];
  return (
    <div className="sheet-form">
      <h2><IdCard size={20} /> Scan ID</h2>
      <p className="muted">Nothing is saved to the guest until you review the details and approve them.</p>
      {opts && !opts.enabled && <div className="info-box">ID scanning is turned off (Administration → ID Scanning). Enter the details by hand.</div>}
      <div className="seg seg-5">
        {ways.filter(([, , on]) => on).map(([k, label]) => <button key={k} className={how === k ? "active" : ""} onClick={() => setHow(k)}>{label}</button>)}
      </div>
      {how === "scanner" && (!scanner ? (
        <div className="info-box warn-box">{station ? `${station.name} has no ID scanner.` : "This computer isn't set to a front-desk station."} Use the phone, type the details, or ask a manager to assign a scanner (Administration → Local Devices).</div>
      ) : scanner.testMode ? (
        <div className="info-box warn-box">{scanner.name} is a test scanner. Use <b>Sample ID</b>.</div>
      ) : scanner.adapter === "keyboard" ? (
        <KeyboardScan busy={busy} onRead={(raw) => submit({ source: "keyboard", raw }, true)} scannerName={scanner.name} />
      ) : (
        <div className="info-box warn-box">{scanner.name} needs its manufacturer's connector, which isn't built yet. Use the phone or type the details.</div>
      ))}
      {how === "phone" && <PhoneLink purpose="id_scan" reservationId={reservationId} guestId={guestId} onDone={fromPhone} />}
      {how === "camera" && busy && <Loading />}
      {how === "manual" && <ManualId busy={busy} onSave={(fields) => submit({ source: "manual", fields })} />}
      {how === "sample" && (
        <div>
          <p><TestBadge /> Sample driver's licenses for practice. They are not real people.</p>
          <div className="action-row">
            <button className="btn" disabled={busy} onClick={() => submit({ source: "test", sample: 0 })}>Valid ID</button>
            <button className="btn" disabled={busy} onClick={() => submit({ source: "test", sample: 1 })}>Expired ID</button>
            <button className="btn" disabled={busy} onClick={() => submit({ source: "test", sample: 2 })}>Guest under 21</button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A 2D scanner in keyboard mode types the barcode text. We read it on our own
 * as soon as the typing stops: no button to press. The box keeps the focus so
 * a scan is never lost.
 */
function KeyboardScan({ onRead, busy, scannerName }: { onRead: (raw: string) => void; busy: boolean; scannerName: string }) {
  const [raw, setRaw] = useState("");
  const [tooShort, setTooShort] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const ref = useRef<HTMLTextAreaElement>(null);
  // Ready again after each read (the box is locked while reading).
  useEffect(() => { if (!busy) ref.current?.focus(); }, [busy]);
  // Scanners "type" the barcode, including line breaks, so Enter can't mean "done". Read once typing stops.
  const change = (v: string) => {
    setRaw(v);
    window.clearTimeout(timer.current);
    setTooShort(null);
    // A license barcode is long. A short scan is usually the small striped barcode that holds only the ID number.
    timer.current = window.setTimeout(() => {
      if (v.trim().length >= 20) { onRead(v); setRaw(""); } else if (v.trim()) { setTooShort(/^\d+$/.test(v.trim()) ? `only ${v.trim().length} digits` : `only ${v.trim().length} characters`); setRaw(""); }
    }, 350);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // Clicked somewhere else in the window? Take the focus back so the next scan lands here.
  const keepFocus = () => window.setTimeout(() => {
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== document.body && a !== ref.current && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) return;
    ref.current?.focus();
  }, 50);
  return (
    <div>
      <div className={`scan-ready ${busy ? "busy" : ""}`}>
        <span className="scan-dot" aria-hidden="true" />
        <span>{busy ? "Reading the ID…" : <>Ready: scan the barcode on the <b>back</b> of the ID with {scannerName}. The details fill in by themselves.</>}</span>
      </div>
      <textarea ref={ref} className="scan-box" rows={3} value={raw} onChange={(e) => change(e.target.value)} onBlur={keepFocus} disabled={busy}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.stopPropagation();
          // Scanners send a barcode's hidden control codes as Ctrl+letter (Ctrl+J = new line…). Keep them out of Chrome's shortcuts.
          if (e.ctrlKey && !e.altKey && !e.metaKey && /^[a-z]$/i.test(e.key) && !/^[acvxz]$/i.test(e.key)) {
            e.preventDefault();
            change(raw + String.fromCharCode(e.key.toUpperCase().charCodeAt(0) - 64));
          }
          if (e.key === "Tab") { e.preventDefault(); change(`${raw}\t`); }
        }} placeholder="Waiting for scan…" aria-label="Scanner input" />
      {tooShort && <div className="form-error" role="alert">The scanner sent {tooShort}, so it read the <b>small striped barcode</b>, not the license data. Scan the <b>large square barcode</b> (PDF417). If it still sends a short number, PDF417 is switched off on the scanner, or it can only read striped barcodes. See its manual for "Enable PDF417".</div>}
      <div className="action-row"><button type="button" className="btn sm" onClick={() => { setRaw(""); setTooShort(null); ref.current?.focus(); }} disabled={!raw}>Clear</button></div>
      <p className="hint">OnePMS can't see keyboard-mode scanners, so it only knows the scanner works when a scan arrives.</p>
    </div>
  );
}

function ManualId({ onSave, busy }: { onSave: (f: Record<string, string>) => void; busy: boolean }) {
  const [f, setF] = useState<Record<string, string>>({ idType: "DL" });
  return (
    <form onSubmit={(e) => { e.preventDefault(); onSave(Object.fromEntries(Object.entries(f).filter(([, v]) => v.trim()))); }}>
      <div className="form-grid">
        {ID_FIELDS.map(([k, label, type]) => (
          <div key={k} className="field"><label>{label}</label><input type={type ?? "text"} value={f[k] ?? ""} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>
        ))}
      </div>
      <button className="btn primary" disabled={busy} style={{ marginTop: 12 }}>Review</button>
    </form>
  );
}

function ScanReview({ scan, mode, received, onApproved, onRescan }: { scan: any; mode: "attach" | "fill"; received?: boolean; onApproved: (r: ApprovedId) => void; onRescan: () => void }) {
  const { can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const [f, setF] = useState<Record<string, string>>(() => Object.fromEntries(ID_FIELDS.map(([k]) => [k, scan.fields[k] ?? ""])));
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const stops = (scan.warnings as any[]).filter((w) => w.severity === "stop");
  const checks = (scan.warnings as any[]).filter((w) => w.severity !== "stop");
  const fields = () => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() || null]));

  const approve = async () => {
    if (stops.length && !ack) return toast("Tick the box to confirm you checked the ID in person", "error");
    if (mode === "fill") return onApproved({ scanId: scan.id, fields: fields() });
    setBusy(true);
    try {
      const r = await api<{ fieldsChanged: string[] }>("POST", `/id-scans/${scan.id}/approve`, { fields: fields(), acknowledgeWarnings: ack });
      toast(r.fieldsChanged.length ? `ID saved · updated ${r.fieldsChanged.length} guest field${r.fieldsChanged.length === 1 ? "" : "s"}` : "ID saved");
      onApproved({ scanId: scan.id, fields: fields() });
    } catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  const reject = async () => {
    const reason = await dialog.ask({ title: "Reject this scan?", message: "Nothing is saved to the guest. The reason is kept in the change history.", ok: "Reject", danger: true, input: { label: "Reason", placeholder: "e.g. wrong person, unreadable" } });
    if (!reason) return;
    try { await api("POST", `/id-scans/${scan.id}/reject`, { reason }); toast("Scan rejected"); onRescan(); } catch (e: any) { toast(e.message, "error"); }
  };

  return (
    <div className="sheet-form">
      <h2><IdCard size={20} /> Review ID {scan.testMode && <TestBadge />}</h2>
      {received && <div className="scan-ok"><CheckCircle2 size={16} /> ID received. Guest information has been filled in below. Check it against the ID before continuing.</div>}
      <p className="muted">From {SOURCE[scan.source] ?? scan.source} · scanned by {scan.scannedByName ?? "—"} · {new Date(scan.createdAt).toLocaleTimeString()}. Check every field against the ID.</p>
      {scan.source !== "manual" && scan.source !== "test" && <p className="hint">The barcode was read successfully. That doesn't prove the ID is genuine: compare the photo and details with the guest.</p>}
      {stops.map((w, i) => <div key={i} className="form-error"><TriangleAlert size={16} /> {w.message}</div>)}
      {checks.map((w, i) => (
        <div key={i} className="info-box warn-box">{w.message}{w.code === "duplicate" && w.guestId && <> <a href={`#/guests/${w.guestId}`} target="_blank" rel="noreferrer">Open profile</a></>}</div>
      ))}
      <div className="scan-review">
        {scan.hasImage && can("guest.id_view") && <img className="id-image" src={`/api/id-scans/${scan.id}/image`} alt="ID photo" />}
        {scan.hasImage && !can("guest.id_view") && <div className="info-box">A photo was taken. Only managers with ID access can view it.</div>}
        <div className="form-grid">
          {ID_FIELDS.map(([k, label, type]) => (
            <div key={k} className="field"><label>{label}</label>
              <input type={type ?? "text"} value={f[k] ?? ""} disabled={k === "idNumber" && !scan.canSeeFullId}
                onChange={(e) => setF({ ...f, [k]: e.target.value })} />
              {k === "idNumber" && !scan.canSeeFullId && <small className="hint">Only the last 4 are shown to you. The full number is stored encrypted.</small>}
            </div>
          ))}
        </div>
      </div>
      {stops.length > 0 && <label className="check"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I checked the ID in person and a manager allows this stay anyway.</label>}
      <div className="action-row">
        <button className="btn primary" disabled={busy} onClick={approve}>{mode === "fill" ? "Use these details" : "Approve and save to guest"}</button>
        <button className="btn" onClick={onRescan}>Scan again</button>
        <button className="btn danger" onClick={reject}>Reject</button>
      </div>
    </div>
  );
}

const SOURCE: Record<string, string> = { phone: "the phone", camera: "this computer's camera", keyboard: "the USB scanner", manual: "typed entry", test: "the sample scanner" };
const ID_TYPE: Record<string, string> = { DL: "Driver License", STATEID: "State ID", PASSPORT: "Passport" };

/**
 * IDs on file for a guest. Numbers show as ••••1234; staff allowed to see ID
 * details can Reveal the full number or View the ID photo (both recorded).
 */
export function GuestIds({ guestId }: { guestId: string }) {
  const { data } = useLoad<any>(`/guests/${guestId}/ids`);
  const toast = useToast();
  const [shown, setShown] = useState<Record<string, string>>({});
  if (!data) return null;
  if (!data.ids.length) return <p className="muted">No ID scanned yet.</p>;
  const reveal = async (id: string) => {
    try { const r = await api<{ number: string }>("POST", `/guest-identifications/${id}/reveal`, {}); setShown((x) => ({ ...x, [id]: r.number })); }
    catch (e: any) { toast(e.message, "error"); }
  };
  return (
    <div className="id-list">
      {data.ids.map((i: any) => {
        const number = i.number ?? shown[i.id];
        return (
          <div key={i.id} className="id-entry">
            <div className="id-entry-head">
              <b>{ID_TYPE[i.idType] ?? i.idType}{i.issuingRegion ? ` · ${i.issuingRegion}` : ""}</b>
              {i.testMode && <TestBadge>Test</TestBadge>}
              {i.source && i.source !== "manual" ? <span className="pill green">✓ Scanned</span> : <span className="pill">Typed</span>}
            </div>
            <dl className="id-facts">
              <dt>ID number</dt>
              <dd>
                <span className="mono">{number ?? `••••${i.numberLast4 ?? ""}`}</span>
                {!number && data.canSeeFullId && i.hasFullNumber && <button className="btn-link" onClick={() => reveal(i.id)}>Reveal</button>}
                {!i.hasFullNumber && <small className="muted"> (only last 4 kept)</small>}
              </dd>
              <dt>Expires</dt><dd className={i.expiresOn && i.expiresOn < new Date().toISOString().slice(0, 10) ? "text-due" : ""}>{i.expiresOn ?? "—"}</dd>
              <dt>Checked</dt><dd>{i.verifiedAt ?? "—"} by {i.verifiedBy ?? "—"}</dd>
              {i.capturedAt && <><dt>Captured</dt><dd>{new Date(i.capturedAt).toLocaleString()}{i.source ? ` · ${SOURCE[i.source] ?? i.source}` : ""}{i.station ? ` · ${i.station}` : ""}</dd></>}
            </dl>
            {i.hasImage && data.canViewImages && i.scanId && <a className="btn sm" href={`/api/id-scans/${i.scanId}/image`} target="_blank" rel="noreferrer">View ID</a>}
          </div>
        );
      })}
    </div>
  );
}

// ================================================================ Room keys
const KEY_ACTION: Record<string, string> = { new: "New keys", duplicate: "Extra key", extend: "Updated expiry", revoke: "Cancelled keys" };
const KEY_TRIGGER: Record<string, string> = { check_in: "check-in", room_move: "room move", extension: "stay extension", check_out: "check-out", manual: "front desk" };

export function KeysSheet({ open, onClose, reservationId, trigger = "manual" }: { open: boolean; onClose: () => void; reservationId: string; trigger?: string }) {
  return <Sheet open={open} onClose={onClose} wide>{open && <Keys reservationId={reservationId} trigger={trigger} onClose={onClose} />}</Sheet>;
}

function Keys({ reservationId, trigger, onClose }: { reservationId: string; trigger: string; onClose: () => void }) {
  const { can } = useMe();
  const { station } = useStation();
  const toast = useToast();
  const k = useLoad<any>(`/reservations/${reservationId}/keys`);
  const [count, setCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  if (!k.data) return <Loading error={k.error} />;
  const d = k.data;
  const n = count ?? d.settings.defaultKeyCount;
  const run = async (action: string, c: number) => {
    setBusy(true);
    try {
      const r = await api<any>("POST", `/reservations/${reservationId}/keys`, { action, count: c, stationId: station?.id ?? null, trigger });
      if (r.error) toast(r.error, "error"); else { toast(r.message); if (trigger !== "manual") onClose(); }
      k.reload();
    } catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  return (
    <div className="sheet-form">
      <h2><KeyRound size={20} /> Room keys {d.testMode && <TestBadge />}</h2>
      {!d.enabled ? (
        <div className="info-box">Electronic keys are off, so make keys on the lock system's own computer. A manager can turn on a lock connector in Administration → Local Devices → Electronic Keys once the lock vendor's interface is approved.</div>
      ) : <>
        <p className="muted">Room <b>{d.room ?? "not assigned"}</b> · {d.activeKeys} key card{d.activeKeys === 1 ? "" : "s"} working{trigger !== "manual" ? ` · after ${KEY_TRIGGER[trigger]}` : ""}.
          {station?.keyEncoder ? ` Encoder: ${station.keyEncoder.name}.` : " This station has no key encoder assigned."}</p>
        {can("key.issue") ? (
          <div className="key-actions">
            <label className="field sm"><span>Cards</span><input type="number" min={1} max={6} value={n} onChange={(e) => setCount(Math.max(1, Math.min(6, Number(e.target.value) || 1)))} /></label>
            <button className="btn primary" disabled={busy || !d.room} onClick={() => run("new", n)} title="Makes new cards; older cards stop working">New keys</button>
            <button className="btn" disabled={busy || !d.room || !d.activeKeys} onClick={() => run("duplicate", 1)}>Extra key</button>
            <button className="btn" disabled={busy || !d.activeKeys} onClick={() => run("extend", d.activeKeys)} title="After changing the departure date">Update expiry</button>
            <button className="btn danger" disabled={busy} onClick={() => run("revoke", 0)}>Cancel keys</button>
          </div>
        ) : <p className="muted">You don't have permission to make keys.</p>}
      </>}
      <h3>History</h3>
      {!d.events.length ? <p className="muted">No keys made for this stay.</p> : (
        <SmartTable id="frontdesk-1"><table className="data-table compact">
          <thead><tr><th>When</th><th>What</th><th>Room</th><th>Cards</th><th>Expires</th><th>By</th><th>Result</th></tr></thead>
          <tbody>{d.events.map((e: any) => (
            <tr key={e.id} className={e.ok ? "" : "row-warn"}>
              <td>{new Date(e.createdAt).toLocaleString()}</td>
              <td>{KEY_ACTION[e.action]} <small className="muted">{KEY_TRIGGER[e.trigger]}</small> {e.testMode && <TestBadge>Test</TestBadge>}</td>
              <td>{e.room}</td><td>{e.keyCount || ""}</td>
              <td>{e.expiresAt ? new Date(e.expiresAt).toLocaleString() : ""}</td>
              <td>{e.by}</td>
              <td className="wrap">{e.ok ? "OK" : "Failed"} · {e.message}</td>
            </tr>
          ))}</tbody>
        </table></SmartTable>
      )}
    </div>
  );
}

/** Asks whether to make/update/cancel keys after a check-in, move, extension or check-out. */
export function useKeyPrompt() {
  const dialog = useDialog();
  const { can } = useMe();
  return async (reservationId: string, trigger: "check_in" | "room_move" | "extension" | "check_out"): Promise<string | null> => {
    if (!can("key.issue")) return null;
    let cfg: any;
    try { cfg = (await api<any>("GET", "/interfaces")).keys; } catch { return null; }
    if (cfg.mode === "off") return null;
    const s = cfg.settings;
    const on = { check_in: s.promptOnCheckIn, room_move: s.promptOnRoomMove, extension: s.promptOnExtension, check_out: s.cancelOnCheckOut }[trigger];
    if (!on) return null;
    if (trigger === "check_out") {
      try { await api("POST", `/reservations/${reservationId}/keys`, { action: "revoke", trigger }); } catch { /* shown in key history */ }
      return null;
    }
    const msg = { check_in: "Make key cards for the guest now?", room_move: "The old room's keys stop working when you make keys for the new room. Make them now?", extension: "Update the key cards to the new departure date?" }[trigger];
    return (await dialog.confirm({ title: "Room keys", message: msg, ok: "Open keys", cancel: "Later" })) ? trigger : null;
  };
}

// ================================================================ Signatures
export function SignSheet({ open, onClose, reservationId, onSigned }: { open: boolean; onClose: () => void; reservationId: string; onSigned?: () => void }) {
  return <Sheet open={open} onClose={onClose} wide>{open && <Sign reservationId={reservationId} onSigned={() => { onSigned?.(); onClose(); }} />}</Sheet>;
}

function Sign({ reservationId, onSigned }: { reservationId: string; onSigned: () => void }) {
  const { station } = useStation();
  const toast = useToast();
  const [templateId, setTemplateId] = useState<string | undefined>(undefined);
  const prep = useLoad<any>(`/reservations/${reservationId}/documents/prepare${templateId ? `?templateId=${templateId}` : ""}`, [templateId]);
  const [how, setHow] = useState<"screen" | "pad" | "phone">("screen");
  const [answers, setAnswers] = useState<Record<string, boolean>>({});
  const [sig, setSig] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!prep.data) return <Loading error={prep.error} />;
  const p = prep.data;
  const pad = station?.signaturePad;
  const missing = p.checkboxes.filter((c: any) => c.required && !answers[c.id]);
  const submit = async () => {
    if (missing.length) return toast("The guest must tick every required box", "error");
    if (!sig) return toast("The guest hasn't signed yet", "error");
    setBusy(true);
    try {
      await api("POST", `/reservations/${reservationId}/documents/sign`, { templateId: p.templateId, signerName: name ?? p.signerName, answers, signatureDataUrl: sig, method: how === "pad" ? "pad" : "screen", stationId: station?.id ?? null });
      toast("Signed and attached to the reservation, guest and folio");
      onSigned();
    } catch (e: any) { toast(e.message, "error"); }
    finally { setBusy(false); }
  };
  return (
    <div className="sheet-form">
      <h2><FileSignature size={20} /> Guest signature</h2>
      <div className="form-grid">
        <div className="field"><label>Document</label>
          <select value={p.templateId} onChange={(e) => { setTemplateId(e.target.value); setAnswers({}); }}>{p.templates.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <small className="hint">Version {p.version}. The signed copy never changes, even if the template is edited later.</small>
        </div>
        <div className="field"><label>Signed by</label><input value={name ?? p.signerName} onChange={(e) => setName(e.target.value)} /></div>
      </div>
      <div className="seg seg-3">
        <button className={how === "screen" ? "active" : ""} onClick={() => setHow("screen")}><Monitor size={14} /> This screen / tablet</button>
        <button className={how === "pad" ? "active" : ""} onClick={() => setHow("pad")} disabled={!pad}><CreditCard size={14} /> Signature pad</button>
        <button className={how === "phone" ? "active" : ""} onClick={() => setHow("phone")}><Smartphone size={14} /> Guest's phone</button>
      </div>
      {how === "phone" ? (
        <PhoneLink purpose="signature" reservationId={reservationId} templateId={p.templateId} onDone={() => { toast("Signed on the guest's phone"); onSigned(); }} />
      ) : <>
        {how === "pad" && pad && (pad.testMode
          ? <p><TestBadge /> {pad.name} is a test pad: the guest signs below and it's recorded as a test signature.</p>
          : pad.adapter === "screen" ? <p className="muted">{pad.name}: the guest signs on the touch screen below.</p>
          : <div className="info-box warn-box">{pad.name} needs its manufacturer's SDK, which isn't connected yet. Sign on screen or send a phone link.</div>)}
        <iframe className="doc-frame" title="Document" sandbox="" srcDoc={p.html} />
        <div className="ack-list">
          {p.checkboxes.map((c: any) => (
            <label key={c.id} className="check"><input type="checkbox" checked={!!answers[c.id]} onChange={(e) => setAnswers({ ...answers, [c.id]: e.target.checked })} /> {c.label}{c.required && " *"}</label>
          ))}
        </div>
        <SignaturePad onChange={setSig} />
        <button className="btn primary block" disabled={busy || (how === "pad" && !!pad && !pad.testMode && pad.adapter !== "screen")} onClick={submit}>Save signed document</button>
      </>}
    </div>
  );
}

/** Signed documents for a reservation or guest, with view and PDF. */
export function SignedDocs({ path }: { path: string }) {
  const { data } = useLoad<any[]>(path);
  if (!data) return null;
  if (!data.length) return <p className="muted">Nothing signed yet.</p>;
  return (
    <SmartTable id="frontdesk-2"><table className="data-table compact">
      <thead><tr><th>Document</th><th>Signed by</th><th>When</th><th>How</th><th>Staff</th><th></th></tr></thead>
      <tbody>{data.map((d) => (
        <tr key={d.id}>
          <td>{d.title} <small className="muted">v{d.templateVersion}</small> {d.testMode && <TestBadge>Test</TestBadge>}</td>
          <td>{d.signerName}</td><td>{new Date(d.signedAt).toLocaleString()}</td>
          <td>{d.method === "phone" ? "Phone" : d.method === "pad" ? "Signature pad" : "Screen"}</td><td>{d.by ?? "—"}</td>
          <td className="action-row">
            <a className="btn sm" href={`/api/signed-documents/${d.id}`} target="_blank" rel="noreferrer">View</a>
            <a className="btn sm" href={`/api/signed-documents/${d.id}?format=pdf`}>PDF</a>
          </td>
        </tr>
      ))}</tbody>
    </table></SmartTable>
  );
}
