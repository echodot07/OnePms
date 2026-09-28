/**
 * Live ID camera, shared by the phone page and "This computer's camera" at
 * the desk. No shutter button:
 *
 *  - "barcode": frames of the back are checked continuously (the phone's own
 *    barcode reader when it has one, otherwise the OnePMS server). The same
 *    barcode has to read twice before it counts (or once, if a second read
 *    doesn't come within a few seconds; ZXing's error correction and the
 *    license check have already passed by then). Horizontal and vertical
 *    IDs, any way round: the guide turns to match what it sees.
 *  - "card": the front is photographed by itself once it's held still.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type DecodeReply = {
  found: boolean; notLicense?: boolean; raw?: string; fingerprint?: string; fieldsRead?: number; name?: string; expiresOn?: string | null; docType?: string; jurisdiction?: string | null;
  rotation?: 0 | 90 | 180 | 270; preprocessing?: string; orientation?: "HORIZONTAL" | "VERTICAL" | "UNKNOWN"; ms?: number;
  summary?: { name: string; dateOfBirth: string | null; address: string | null; city: string | null; region: string | null; postalCode: string | null; idLast4: string | null; expiresOn: string | null };
  hint?: { barcodeSeen: boolean; orientation: "HORIZONTAL" | "VERTICAL" | "UNKNOWN"; size: number | null; dark: boolean };
};
/** How the barcode was read. No ID details: kept in the change history. */
export type ScanInfo = { rotation?: 0 | 90 | 180 | 270; preprocessing?: string; orientation?: string; ms?: number; frames: number; confirmedReads: number };
export type Confirmed = { reply: DecodeReply; info: ScanInfo; fullFrame: string | null };

/** Live camera needs a secure page (https or this computer). */
export const liveCameraOk = () => typeof window !== "undefined" && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;

const SCAN_INTERVAL_MS = 150;       // at most ~6 checks a second
const CONFIRM_WITHIN_MS = 2500;     // wait this long for a matching second read
const HELP_AFTER_MS = 20_000;       // then show tips and "Enter manually"
const STEADY_NEEDED = 6;            // front photo: 6 × 200 ms held still

type CamError = { title: string; text: string; retry: boolean };
function cameraError(e: any): CamError {
  const n = e?.name;
  if (n === "NotAllowedError" || n === "SecurityError") return { title: "Camera access required", text: "OnePMS needs the camera to scan the guest's ID. Allow the camera for this site (in the browser's address bar or settings), then try again.", retry: true };
  if (n === "NotFoundError" || n === "OverconstrainedError") return { title: "No camera found", text: "This device has no camera OnePMS can use.", retry: false };
  if (n === "NotReadableError" || n === "AbortError") return { title: "Camera is busy", text: "Another app or browser tab is using the camera. Close it and try again.", retry: true };
  return { title: "The camera couldn't start", text: "Try again, or enter the details by hand.", retry: true };
}

/** Full camera frame (what staff saw), for the ID photo. */
function fullFrame(v: HTMLVideoElement, max = 2560, quality = 0.88) {
  if (!v.videoWidth) return null;
  const k = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
  c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", quality);
}

export function IdCamera({ kind, decode, onConfirmed, onPhoto, onCancel, onManual, onCamera, facing = "environment", title }: {
  kind: "barcode" | "card";
  decode?: (body: { imageDataUrl?: string; raw?: string }) => Promise<DecodeReply>;
  onConfirmed?: (c: Confirmed) => void;
  onPhoto?: (dataUrl: string) => void;
  onCancel: () => void;
  onManual?: () => void;
  /** The camera's name, e.g. "Back Camera" (device test page). */
  onCamera?: (label: string) => void;
  /** Desk webcams face the user. */
  facing?: "environment" | "user";
  title?: string;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [error, setError] = useState<CamError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"starting" | "looking" | "found">("starting");
  const [torch, setTorch] = useState<boolean | null>(null);
  const [guide, setGuide] = useState<"HORIZONTAL" | "VERTICAL">("HORIZONTAL");
  const [tip, setTip] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const [restartAt, setRestartAt] = useState(Date.now());

  // ---- Camera on; off again when leaving (and when the page is hidden).
  useEffect(() => {
    let alive = true;
    setError(null); setStatus("starting");
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing }, width: { ideal: 3840 }, height: { ideal: 2160 } }, audio: false })
      .then(async (s) => {
        if (!alive) { s.getTracks().forEach((t) => t.stop()); return; }
        stream.current = s;
        video.current!.srcObject = s;
        await video.current!.play().catch(() => {});
        const track = s.getVideoTracks()[0];
        if (track?.label) onCamera?.(track.label);
        const caps = (track?.getCapabilities?.() ?? {}) as any;
        if (caps.torch) setTorch(false);
        // Keep refocusing: the ID is held close to the camera.
        if (caps.focusMode?.includes?.("continuous")) await track!.applyConstraints({ advanced: [{ focusMode: "continuous" } as any] }).catch(() => {});
        setStatus("looking");
      })
      .catch((e) => alive && setError(cameraError(e)));
    const stop = () => { stream.current?.getTracks().forEach((t) => t.stop()); stream.current = null; };
    window.addEventListener("pagehide", stop);
    return () => { alive = false; window.removeEventListener("pagehide", stop); stop(); if (video.current) video.current.srcObject = null; };
  }, [facing, attempt]);

  /** Part of the camera picture: inside the guide box (plus margin), or most of the view ("wide"). Recomputed every time, so turning the phone just works. */
  const grab = useCallback((maxW: number, area: "guide" | "wide" = "guide") => {
    const v = video.current, g = box.current;
    if (!v || !g) return null;
    const vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return null;
    const vr = v.getBoundingClientRect(), gr = g.getBoundingClientRect();
    const scale = Math.max(vr.width / vw, vr.height / vh); // object-fit: cover
    const offX = (vr.width - vw * scale) / 2, offY = (vr.height - vh * scale) / 2;
    let x: number, y: number, w: number, h: number;
    if (area === "wide") {
      const side = Math.min(vr.width, vr.height) * 0.9;
      x = (vr.width / 2 - side / 2 - offX) / scale; y = (gr.top + gr.height / 2 - vr.top - side / 2 - offY) / scale; w = h = side / scale;
    } else {
      const pad = 0.1;
      x = (gr.left - vr.left - offX) / scale; y = (gr.top - vr.top - offY) / scale; w = gr.width / scale; h = gr.height / scale;
      x -= w * pad; y -= h * pad; w *= 1 + pad * 2; h *= 1 + pad * 2;
    }
    x = Math.max(0, x); y = Math.max(0, y); w = Math.min(vw - x, w); h = Math.min(vh - y, h);
    const k = Math.min(1, maxW / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    c.getContext("2d")!.drawImage(v, x, y, w, h, 0, 0, c.width, c.height);
    return c;
  }, []);

  // ---- Barcode: check frames until the same license reads twice.
  const done = useRef(false);
  useEffect(() => {
    if (kind !== "barcode" || status !== "looking" || !decode) return;
    let stop = false;
    const BD = (window as any).BarcodeDetector;
    let local: any = null;
    try { local = BD ? new BD({ formats: ["pdf417"] }) : null; } catch { local = null; }
    const started = Date.now();
    let frames = 0, first: { reply: DecodeReply; key: string; at: number } | null = null, reads = 0;
    let last = 0;
    const accept = (reply: DecodeReply) => {
      done.current = true;
      setStatus("found");
      navigator.vibrate?.([120, 60, 120]);
      const frame = video.current ? fullFrame(video.current) : null;
      const info: ScanInfo = { frames, confirmedReads: reads, ms: Date.now() - started, ...(reply.rotation != null ? { rotation: reply.rotation } : {}), ...(reply.preprocessing ? { preprocessing: reply.preprocessing } : {}), ...(reply.orientation ? { orientation: reply.orientation } : {}) };
      setTimeout(() => onConfirmed?.({ reply, info, fullFrame: frame }), 350);
    };
    (async () => {
      while (!stop && !done.current) {
        const wait = SCAN_INTERVAL_MS - (Date.now() - last);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        if (stop) return;
        last = Date.now();
        frames++;
        // Mostly the guide box; every third frame a wider view, to find a card held another way.
        const c = grab(2400, frames % 3 === 0 ? "wide" : "guide");
        if (!c) continue;
        try {
          let reply: DecodeReply | null = null;
          if (local) {
            const r = await local.detect(c).catch(() => []);
            if (r[0]?.rawValue) {
              reply = await decode({ raw: r[0].rawValue });
              if (reply.found) reply.preprocessing = "PHONE_READER";
            }
          }
          if (!reply?.found) reply = await decode({ imageDataUrl: c.toDataURL("image/jpeg", 0.92) });
          if (stop) return;
          const key = reply.found ? reply.raw ?? reply.fingerprint : undefined;
          if (key) {
            if (reply.orientation === "VERTICAL" || reply.orientation === "HORIZONTAL") setGuide(reply.orientation);
            // The same barcode twice (it can be turned differently each time).
            if (first && first.key === key) { reads = 2; accept(reply); return; }
            first = { reply, key, at: Date.now() }; reads = 1;
            setTip("Almost there… hold steady");
            continue;
          }
          if (reply.notLicense) setTip("That barcode isn't a driver's license or state ID. Use the barcode on the back of the ID.");
          else if (reply.hint) {
            const h = reply.hint;
            if (h.barcodeSeen && (h.orientation === "VERTICAL" || h.orientation === "HORIZONTAL")) setGuide(h.orientation);
            setTip(h.dark ? "Too dark. Turn on the light or move to brighter light."
              : !h.barcodeSeen ? "Position the back of the ID inside the frame"
              : h.size != null && h.size < 0.45 ? "Move closer"
              : h.size != null && h.size > 0.98 ? "Move a little farther away"
              : "Reading barcode… hold steady");
          }
        } catch (e: any) {
          if (e.status === 429 || e.status === 410) { setError({ title: e.status === 410 ? "This link has ended" : "Too many tries", text: e.message, retry: false }); return; }
          setTip("Connection problem. Still trying…");
        }
        // One good read and no second one soon: it already passed error correction and the license check.
        if (first && Date.now() - first.at > CONFIRM_WITHIN_MS) { accept(first.reply); return; }
        if (!first && Date.now() - Math.max(started, restartAt) > HELP_AFTER_MS) setHelp(true);
      }
    })();
    return () => { stop = true; };
  }, [kind, status, decode, grab, onConfirmed, restartAt]);

  // ---- Front of the card: take the picture by itself once held still inside the box.
  const shoot = useCallback(() => {
    const c = grab(1600);
    if (c) onPhoto?.(c.toDataURL("image/jpeg", 0.85));
  }, [grab, onPhoto]);
  const [steady, setSteady] = useState(0);
  useEffect(() => {
    if (kind !== "card" || status !== "looking") return;
    let prev: Float32Array | null = null, calm = 0;
    const started = Date.now();
    const small = document.createElement("canvas");
    small.width = 64; small.height = 40;
    const g = small.getContext("2d", { willReadFrequently: true })!;
    const t = setInterval(() => {
      const c = grab(640);
      if (!c) return;
      g.drawImage(c, 0, 0, 64, 40);
      const px = g.getImageData(0, 0, 64, 40).data;
      const cur = new Float32Array(64 * 40);
      let sum = 0, sq = 0;
      for (let i = 0; i < cur.length; i++) { const v = (px[i * 4]! + px[i * 4 + 1]! + px[i * 4 + 2]!) / 3; cur[i] = v; sum += v; sq += v * v; }
      const mean = sum / cur.length, spread = Math.sqrt(sq / cur.length - mean * mean);
      let diff = 0;
      if (prev) { for (let i = 0; i < cur.length; i++) diff += Math.abs(cur[i]! - prev[i]!); diff /= cur.length; }
      prev = cur;
      // Something with detail is in the box (not an empty table), bright enough, and not moving.
      setTip(mean < 45 ? "Too dark. Turn on the light." : null);
      calm = spread > 18 && mean >= 45 && diff > 0 && diff < 5 ? calm + 1 : 0;
      setSteady(calm);
      if (calm >= STEADY_NEEDED && Date.now() - started > 1500) {
        clearInterval(t);
        setStatus("found");
        navigator.vibrate?.(80);
        setTimeout(shoot, 250);
      }
    }, 200);
    return () => clearInterval(t);
  }, [kind, status, grab, shoot]);

  const toggleTorch = async () => {
    const t = stream.current?.getVideoTracks()[0];
    if (!t) return;
    try { await t.applyConstraints({ advanced: [{ torch: !torch } as any] }); setTorch(!torch); } catch { /* not supported */ }
  };

  if (error) return (
    <div className="phone-card cam-error">
      <h2>{error.title}</h2>
      <p>{error.text}</p>
      <div className="action-row">
        {error.retry && <button className="btn primary" onClick={() => setAttempt((n) => n + 1)}>{error.title === "Camera access required" ? "Allow camera" : "Try again"}</button>}
        {onManual && <button className="btn" onClick={onManual}>Enter manually</button>}
        <button className="btn" onClick={onCancel}>Back</button>
      </div>
    </div>
  );

  const guideClass = kind === "card" ? "card" : guide === "VERTICAL" ? "barcode vertical" : "barcode";
  return (
    <div className="cam">
      <video ref={video} playsInline muted />
      {title && <div className="cam-title">{title}</div>}
      <div className={`cam-guide ${guideClass} ${status === "found" ? "ok" : ""}`} ref={box}>
        <i className="tl" /><i className="tr" /><i className="bl" /><i className="br" />
        {kind === "barcode" && <span className="cam-line" />}
      </div>
      <div className="cam-tip" aria-live="polite">
        {status === "starting" ? "Starting camera…"
          : status === "found" ? (kind === "barcode" ? "✓ ID scanned" : "✓ Picture taken")
          : kind === "barcode" ? (
            <>
              <b>{tip ?? "Hold the back of the ID here"}</b>
              <small>Scanning automatically… {guide === "VERTICAL" ? "Vertical ID." : "Horizontal or vertical IDs both work."}</small>
            </>
          )
          : tip ?? (steady > 1 ? `Hold still… ${"●".repeat(Math.min(steady, STEADY_NEEDED))}${"○".repeat(Math.max(0, STEADY_NEEDED - steady))}`
            : "Now the front. Line it up inside the box and hold still. The picture is taken by itself.")}
      </div>
      {help && status === "looking" && (
        <div className="cam-help" role="dialog" aria-label="Trouble reading the barcode">
          <b>We're having trouble reading the barcode.</b>
          <ul><li>Move the camera slightly closer</li><li>Keep the ID flat</li><li>Tilt a little to get rid of glare</li>{torch !== null && <li>Turn on the light</li>}<li>Hold still</li></ul>
          <div className="action-row">
            <button className="btn primary" onClick={() => { setHelp(false); setRestartAt(Date.now()); }}>Try again</button>
            {onManual && <button className="btn" onClick={onManual}>Enter manually</button>}
          </div>
        </div>
      )}
      <div className="cam-bar">
        <button className="btn" onClick={onCancel}>Cancel</button>
        {torch !== null && <button className="btn" onClick={toggleTorch}>{torch ? "Light off" : "Light on"}</button>}
        {kind === "card" && <button className="btn" disabled={status !== "looking"} onClick={shoot}>Take picture now</button>}
        {kind === "barcode" && onManual && <button className="btn" onClick={onManual}>Enter manually</button>}
      </div>
    </div>
  );
}
