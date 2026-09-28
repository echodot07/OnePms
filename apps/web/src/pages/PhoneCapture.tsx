/**
 * The page a phone opens from the front desk's QR code (#/capture/<token>).
 * No sign-in: the one-time link itself is the permission, and it can only
 * send an ID or a signature into the one check-in it was made for.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, CheckCircle2, IdCard } from "lucide-react";
import { api } from "../api";
import { SignaturePad } from "./FrontDesk";
import { IdCamera, liveCameraOk, type Confirmed, type DecodeReply, type ScanInfo } from "./IdCamera";

export function PhoneCapture({ token }: { token: string }) {
  const [info, setInfo] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => { api("GET", `/public/capture/${token}`).then(setInfo).catch((e) => setError(e.message)); }, [token]);
  return (
    <div className="phone-page">
      <header><b>{info?.hotel ?? "OnePMS"}</b><small>Secure link from the front desk</small></header>
      {error && <div className="form-error">{error}</div>}
      {done && <div className="phone-done"><CheckCircle2 size={40} /><h2>{info?.purpose === "id_scan" ? "ID sent to the front desk" : "Sent"}</h2><p>You may close this window.</p></div>}
      {!done && info?.purpose === "id_scan" && <IdCapture token={token} photoMode={info.photo ?? "front"} onDone={() => setDone(true)} />}
      {!done && info?.purpose === "signature" && <SignCapture token={token} doc={info.document} onDone={() => setDone(true)} />}
      {!info && !error && <p className="muted">Loading…</p>}
    </div>
  );
}

/** Shrinks a photo so it uploads quickly (and stays under the 4 MB limit). */
async function shrink(file: File, max = 1600, quality = 0.82): Promise<string> {
  const img = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", quality);
}

const FIELDS: [string, string, string?][] = [["firstName", "First name"], ["lastName", "Last name"], ["dateOfBirth", "Date of birth", "date"], ["idNumber", "ID number"], ["issuingRegion", "State"], ["expiresOn", "Expires", "date"], ["address", "Address"], ["city", "City"], ["region", "State (address)"], ["postalCode", "ZIP"]];

const us = (d: string | null | undefined) => (d ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}` : "—");

/** "✓ ID SCANNED" card: what was read, before it goes to the desk. */
function ScannedCard({ r }: { r: DecodeReply }) {
  const x = r.summary;
  return (
    <div className="id-scanned">
      <div className="id-scanned-head"><CheckCircle2 size={28} /> ID scanned</div>
      <small>{[r.jurisdiction, r.docType].filter(Boolean).join(" ")} · barcode read successfully</small>
      {x && (
        <dl>
          <dt>Name</dt><dd>{x.name || "—"}</dd>
          <dt>Date of birth</dt><dd>{us(x.dateOfBirth)}</dd>
          <dt>Address</dt><dd>{[x.address, x.city, [x.region, x.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "—"}</dd>
          <dt>ID number</dt><dd>{x.idLast4 ? `••••${x.idLast4}` : "—"}</dd>
          <dt>Expires</dt><dd>{us(x.expiresOn)}</dd>
        </dl>
      )}
    </div>
  );
}

/**
 * Phone flow, no shutter button: barcode reads by itself → "✓ ID scanned" →
 * front photo takes itself (if the hotel keeps ID photos) → sends by itself.
 * "photoMode" comes from ID Scanning settings: front | back | none.
 */
function IdCapture({ token, photoMode, onDone }: { token: string; photoMode: "front" | "back" | "none"; onDone: () => void }) {
  const live = liveCameraOk();
  const [step, setStep] = useState<"barcode" | "scanned" | "front" | "sending" | "form">(live ? "barcode" : "form");
  const [hit, setHit] = useState<Confirmed | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [back, setBack] = useState<string | null>(null);
  const [f, setF] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const backRef = useRef<HTMLInputElement>(null);
  const front = useRef<HTMLInputElement>(null);

  const decode = useCallback((body: { imageDataUrl?: string; raw?: string }) => api<DecodeReply>("POST", `/public/capture/${token}/decode`, body), [token]);

  const send = useCallback(async (x: { raw?: string; image?: string | null; info?: ScanInfo; fields?: Record<string, string>; backImage?: string | null }) => {
    setBusy(true); setMsg(null);
    try {
      await api("POST", `/public/capture/${token}/id`, {
        ...(x.raw ? { raw: x.raw } : {}), ...(x.backImage ? { backImageDataUrl: x.backImage } : {}),
        ...(x.fields && Object.keys(x.fields).length ? { fields: x.fields } : {}), ...(x.image ? { imageDataUrl: x.image } : {}), ...(x.info ? { scanInfo: x.info } : {}),
      });
      onDone();
    } catch (e: any) {
      setMsg(e.status === 410 ? e.message : `Couldn't send: ${e.message}`);
      setStep("form");
      if (e.status === 422) setBack(null);
    } finally { setBusy(false); }
  }, [token, onDone]);

  const onConfirmed = useCallback((c: Confirmed) => { setHit(c); setStep("scanned"); }, []);

  // After "✓ ID scanned": straight on to the front photo, or send now.
  useEffect(() => {
    if (step !== "scanned" || !hit) return;
    const t = setTimeout(() => {
      if (photoMode === "front") setStep("front");
      else { setStep("sending"); void send({ raw: hit.reply.raw!, image: photoMode === "back" ? hit.fullFrame : null, info: hit.info }); }
    }, 1600);
    return () => clearTimeout(t);
  }, [step, hit, photoMode, send]);

  const onFront = useCallback((d: string) => {
    setPhoto(d);
    if (hit) { setStep("sending"); void send({ raw: hit.reply.raw!, image: d, info: hit.info }); }
    else setStep("form");
  }, [hit, send]);

  // Photo of the back instead of the live camera (plain http): read it on the server first.
  const onBackFile = async (file: File | undefined) => {
    if (!file) return;
    const dataUrl = await shrink(file, 2400, 0.92);
    setMsg("Reading barcode…");
    try {
      const r = await decode({ imageDataUrl: dataUrl });
      if (r.found && r.raw) { setHit({ reply: r, info: { frames: 1, confirmedReads: 1, ...(r.rotation != null ? { rotation: r.rotation } : {}), ...(r.preprocessing ? { preprocessing: r.preprocessing } : {}) }, fullFrame: dataUrl }); setMsg(null); return; }
      setBack(dataUrl);
      setMsg(r.notLicense ? "That barcode isn't a driver's license or state ID." : "The barcode couldn't be read from that picture. Try again closer and in focus, or type the details.");
    } catch (e: any) { setMsg(e.message); }
  };

  if (step === "barcode") return <IdCamera kind="barcode" title="Scan guest ID" decode={decode} onConfirmed={onConfirmed} onCancel={() => setStep("form")} onManual={() => setStep("form")} />;
  if (step === "front") return <IdCamera kind="card" title="Front of the ID" onPhoto={onFront} onCancel={() => setStep("form")} />;
  if (step === "scanned" || step === "sending") return (
    <div className="phone-card">
      {hit && <ScannedCard r={hit.reply} />}
      <p className="muted">{step === "sending" || busy ? "Sending to the front desk…" : photoMode === "front" ? "Next: turn the ID over for a photo of the front." : "Sending to the front desk…"}</p>
      {step === "scanned" && (
        <div className="action-row">
          <button className="btn" onClick={() => { setHit(null); setStep("barcode"); }}>Retake</button>
          <button className="btn primary" onClick={() => (photoMode === "front" ? setStep("front") : (setStep("sending"), void send({ raw: hit!.reply.raw!, image: photoMode === "back" ? hit!.fullFrame : null, info: hit!.info })))}>Continue</button>
        </div>
      )}
    </div>
  );

  // Fallback form: no live camera, cancelled, or sending failed.
  return (
    <div className="phone-card">
      <h2><IdCard size={20} /> Scan the guest's ID</h2>
      <p className="muted">The front desk reviews everything before it's saved.</p>
      <input ref={backRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => onBackFile(e.target.files?.[0])} />
      <input ref={front} type="file" accept="image/*" capture="environment" hidden onChange={async (e) => { const x = e.target.files?.[0]; if (x) setPhoto(await shrink(x)); }} />
      {!live && <div className="info-box warn-box">This page isn't on a secure (https) link, so the live camera can't open. Use the photo buttons, or ask the front desk to start OnePMS with <b>npm run start:lan</b>.</div>}
      {hit ? <ScannedCard r={hit.reply} />
        : !live && <div className="guide-sample"><div className="guide-card"><span className="guide-bar" /></div><small>Photograph the back, flat and close, so the long barcode fills the picture.</small></div>}
      <button className={`btn block ${hit ? "" : "primary"}`} onClick={() => (live ? setStep("barcode") : backRef.current?.click())}><Camera size={16} /> {hit ? "Scan the back again" : "Scan the barcode (back)"}</button>
      {photoMode !== "none" && <button className={`btn block ${hit && !photo ? "primary" : ""}`} onClick={() => (live ? setStep("front") : front.current?.click())}><Camera size={16} /> {photo ? "✓ Front taken · retake" : "Photo of the front"}</button>}
      {photo && <img className="id-image" src={photo} alt="ID front" />}
      {msg && <p className="hint">{msg}</p>}
      {!hit && (
        <details>
          <summary>Enter manually</summary>
          {FIELDS.map(([k, label, type]) => (
            <label key={k} className="field"><span>{label}</span><input type={type ?? "text"} value={f[k] ?? ""} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></label>
          ))}
        </details>
      )}
      <button className="btn primary block" disabled={busy || (!hit && !back && !photo && !Object.values(f).some((v) => v.trim()))}
        onClick={() => send({ raw: hit?.reply.raw, image: photo ?? (photoMode === "back" ? hit?.fullFrame : null), info: hit?.info, backImage: hit ? null : back, fields: Object.fromEntries(Object.entries(f).filter(([, v]) => v.trim())) })}>
        {busy ? "Sending…" : "Send to front desk"}
      </button>
    </div>
  );
}

function SignCapture({ token, doc, onDone }: { token: string; doc: any; onDone: () => void }) {
  const [answers, setAnswers] = useState<Record<string, boolean>>({});
  const [name, setName] = useState<string>(doc.signerName ?? "");
  const [sig, setSig] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const missing = doc.checkboxes.filter((c: any) => c.required && !answers[c.id]);
  const send = async () => {
    if (missing.length) return setMsg("Please tick every box marked *.");
    if (!sig) return setMsg("Please sign in the box.");
    setBusy(true); setMsg(null);
    try { await api("POST", `/public/capture/${token}/signature`, { signerName: name, answers, signatureDataUrl: sig }); onDone(); }
    catch (e: any) { setMsg(e.message); }
    finally { setBusy(false); }
  };
  return (
    <div className="phone-card">
      <h2>{doc.name}</h2>
      <iframe className="doc-frame" title="Document" sandbox="" srcDoc={doc.html} />
      {doc.checkboxes.map((c: any) => (
        <label key={c.id} className="check"><input type="checkbox" checked={!!answers[c.id]} onChange={(e) => setAnswers({ ...answers, [c.id]: e.target.checked })} /> {c.label}{c.required && " *"}</label>
      ))}
      <label className="field"><span>Your full name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <SignaturePad onChange={setSig} height={200} />
      {msg && <div className="form-error">{msg}</div>}
      <button className="btn primary block" disabled={busy} onClick={send}>Sign and send</button>
    </div>
  );
}
