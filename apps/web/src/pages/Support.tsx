/**
 * Support: write to the OnePMS team. First and last name, email and what you
 * need are required; a screenshot helps (choose a file or paste it with
 * Ctrl+V). Your earlier requests and their status are listed below.
 */
import { useEffect, useState } from "react";
import { ImagePlus, LifeBuoy, Send, X } from "lucide-react";
import { api } from "../api";
import { Field, Loading, PageHead, Sheet, useLoad, useMe, useToast } from "../ui";
import { SmartTable } from "../smartTable";

const TOPICS: [string, string][] = [["question", "A question"], ["problem", "Something isn't working"], ["billing", "Billing / subscription"], ["feature", "An idea for OnePMS"], ["other", "Something else"]];
const TOPIC = Object.fromEntries(TOPICS);
const STATUS: Record<string, [string, string]> = { open: ["Waiting for reply", "orange"], answered: ["Answered", "green"], closed: ["Closed", ""] };
const MAX = 5 * 1024 * 1024;

export type Shot = { contentType: "image/jpeg" | "image/png" | "image/webp"; dataBase64: string; preview: string; name: string };

/** Reads a picture; big ones are shrunk to a JPEG so they fit (5 MB). */
export async function readShot(file: File): Promise<Shot> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error("Choose a JPEG, PNG or WebP picture (a screenshot works).");
  let blob: Blob = file;
  if (file.size > MAX) {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    blob = await new Promise<Blob>((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("Couldn't read that picture"))), "image/jpeg", 0.85));
    if (blob.size > MAX) throw new Error("That picture is too big even after shrinking. Try a smaller screenshot.");
  }
  const url = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => no(new Error("Couldn't read that file")); r.readAsDataURL(blob); });
  return { contentType: blob.type as Shot["contentType"], dataBase64: url.split(",")[1]!, preview: url, name: file.name || "Pasted screenshot" };
}

export function ShotPicker({ shot, onChange, label = "Screenshot or photo (optional)" }: { shot: Shot | null; onChange: (s: Shot | null) => void; label?: string }) {
  const toast = useToast();
  const take = async (f: File | undefined | null) => { if (!f) return; try { onChange(await readShot(f)); } catch (e: any) { toast(e.message, "error"); } };
  // Paste a screenshot straight from the clipboard.
  useEffect(() => {
    const h = (e: ClipboardEvent) => { const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith("image/")); if (f) { e.preventDefault(); take(f); } };
    window.addEventListener("paste", h);
    return () => window.removeEventListener("paste", h);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="field wide shot-field">
      <label>{label}</label>
      {shot ? (
        <div className="shot-preview">
          <img src={shot.preview} alt="Screenshot to send" />
          <div><b>{shot.name}</b><small className="muted">{Math.round((shot.dataBase64.length * 3) / 4 / 1024)} KB</small></div>
          <button type="button" className="btn sm" onClick={() => onChange(null)}><X size={14} /> Remove</button>
        </div>
      ) : (
        <label className="shot-drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); take(e.dataTransfer.files[0]); }}>
          <ImagePlus size={22} />
          <span><b>Choose a picture</b>, drag it here, or press <kbd>Ctrl</kbd>+<kbd>V</kbd> to paste a screenshot</span>
          <small className="muted">JPEG, PNG or WebP</small>
          <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => take(e.target.files?.[0])} />
        </label>
      )}
    </div>
  );
}

export function Support() {
  const { me } = useMe();
  const toast = useToast();
  const mine = useLoad<any[]>("/support/mine");
  const [first, ...rest] = me.user.displayName.trim().split(/\s+/);
  const blank = { firstName: first ?? "", lastName: rest.join(" "), email: me.user.email, phone: "", topic: "question", reason: "" };
  const [f, setF] = useState(blank);
  const [shot, setShot] = useState<Shot | null>(null);
  const [busy, setBusy] = useState(false);
  const [sentOk, setSentOk] = useState(false);
  const [missing, setMissing] = useState<string[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setSentOk(false); };

  /** Says exactly what's still needed instead of a greyed-out button. */
  const problems = () => [
    !f.firstName.trim() && ["firstName", "your first name"],
    !f.lastName.trim() && ["lastName", "your last name"],
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email.trim()) && ["email", "a valid email"],
    f.reason.trim().length < 5 && ["reason", "how we can help (at least a few words)"],
  ].filter(Boolean) as [string, string][];

  const submit = async () => {
    const p = problems();
    setMissing(p.map(([, label]) => label));
    if (p.length) { document.querySelector<HTMLElement>(`[name="${p[0]![0]}"]`)?.focus(); return; }
    setBusy(true);
    try {
      await api("POST", "/support", { ...f, phone: f.phone.trim() || null, screenshot: shot ? { contentType: shot.contentType, dataBase64: shot.dataBase64 } : null });
      toast("Sent. We'll get back to you by email.");
      setF({ ...blank, topic: "question" }); setShot(null); setSentOk(true); mine.reload();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };

  return (
    <>
      <PageHead eyebrow="Help" title="Support" sub="Questions, problems or ideas: write to the OnePMS team. We answer by email." />
      <div className="support-layout">
        <form className="panel" noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <div className="panel-head"><div><h2><LifeBuoy size={18} style={{ verticalAlign: -3 }} /> Contact support</h2><span>Fields marked * are required.</span></div></div>
          {sentOk && <div className="info-box" style={{ margin: "16px 20px 0" }}>✅ Your message was sent. You'll find it below with its status.</div>}
          <div className="form-section">
            <div className="form-grid cols-2">
              <Field label="First name *"><input name="firstName" value={f.firstName} onChange={set("firstName")} required maxLength={60} autoComplete="given-name" /></Field>
              <Field label="Last name *"><input name="lastName" value={f.lastName} onChange={set("lastName")} required maxLength={60} autoComplete="family-name" /></Field>
              <Field label="Email *" hint="We reply here."><input name="email" type="email" value={f.email} onChange={set("email")} required maxLength={200} autoComplete="email" /></Field>
              <Field label="Phone (optional)"><input type="tel" value={f.phone} onChange={set("phone")} maxLength={40} autoComplete="tel" /></Field>
              <Field label="What is it about? *" wide>
                <div className="topic-chips" role="radiogroup" aria-label="Topic">
                  {TOPICS.map(([k, label]) => (
                    <label key={k} className={`chip ${f.topic === k ? "on" : ""}`}>
                      <input type="radio" name="topic" value={k} checked={f.topic === k} onChange={set("topic")} />{label}
                    </label>
                  ))}
                </div>
              </Field>
              <Field label="How can we help? *" wide hint="What happened, on which screen, and what you expected. The more detail, the faster we can help.">
                <textarea name="reason" rows={6} value={f.reason} onChange={set("reason")} required minLength={5} maxLength={4000} placeholder="e.g. The room rack doesn't load on the lobby PC since this morning…" />
              </Field>
              <ShotPicker shot={shot} onChange={setShot} />
            </div>
            <div className="action-row" style={{ marginTop: 16 }}>
              {missing.length > 0 && problems().length > 0 && <div className="form-error" role="alert" style={{ width: "100%" }}>Please add {problems().map(([, l]) => l).join(", ")}.</div>}
              <button className="btn primary" disabled={busy}><Send size={16} /> {busy ? "Sending…" : "Send to support"}</button>
            </div>
          </div>
        </form>

        <div className="panel">
          <div className="panel-head"><div><h2>My requests</h2><span>What you sent and whether we've answered.</span></div></div>
          {!mine.data ? <Loading error={mine.error} /> : !mine.data.length ? <div className="empty-note">Nothing sent yet.</div> : (
            <SmartTable id="support-mine" placeholder="Search my requests">
              <table className="data-table compact">
                <thead><tr><th>Sent</th><th>Topic</th><th>Message</th><th>Status</th><th data-nosort /></tr></thead>
                <tbody>{mine.data.map((r) => (
                  <tr key={r.id}>
                    <td data-sort={r.createdAt}>{new Date(r.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                    <td>{TOPIC[r.topic] ?? r.topic}</td>
                    <td className="cell-wrap">{r.reason.length > 140 ? `${r.reason.slice(0, 140)}…` : r.reason}
                      {r.hasScreenshot && <a className="muted" style={{ display: "block" }} href={`/api/support/${r.id}/screenshot`} target="_blank" rel="noreferrer">View screenshot</a>}
                      {r.adminNote && <small style={{ display: "block", marginTop: 4 }}><b>OnePMS:</b> {r.adminNote}</small>}</td>
                    <td><span className={`pill ${STATUS[r.status]?.[1] ?? ""}`}>{STATUS[r.status]?.[0] ?? r.status}</span>{r.replies > 0 && <small className="muted" style={{ display: "block" }}>{r.replies} repl{r.replies === 1 ? "y" : "ies"}</small>}</td>
                    <td className="num"><button className="btn sm" onClick={() => setOpenId(r.id)}>Open</button></td>
                  </tr>
                ))}</tbody>
              </table>
            </SmartTable>
          )}
        </div>
      </div>
      <Sheet open={!!openId} onClose={() => setOpenId(null)} wide>{openId && <SupportThread id={openId} onChanged={mine.reload} />}</Sheet>
    </>
  );
}

const when = (d: string) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

/**
 * One request in full: the whole message, the screenshot, and the
 * conversation with a reply box. `admin` = seen from Super Admin.
 */
export function SupportThread({ id, admin, onChanged }: { id: string; admin?: boolean; onChanged?: () => void }) {
  const { data, error, reload } = useLoad<any>(`/support/${id}`, [id]);
  const toast = useToast();
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  if (!data) return <Loading error={error} />;
  const send = async () => {
    if (!reply.trim()) return toast("Write a reply first", "error");
    setBusy(true);
    try {
      await api("POST", `/support/${id}/messages`, { body: reply.trim() });
      setReply("");
      toast(admin ? "Reply sent. They also get it by email." : "Reply sent");
      reload();
      onChanged?.();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const setStatus = async (status: string) => {
    try {
      await api("PATCH", `/platform/support/${id}`, { status });
      toast(status === "closed" ? "Closed" : status === "open" ? "Reopened" : "Marked answered");
      reload();
      onChanged?.();
    } catch (e: any) { toast(e.message, "error"); }
  };
  const closed = data.status === "closed";
  return (
    <div className="sheet-form support-thread">
      <div className="sheet-title-row">
        <h2>{TOPIC[data.topic] ?? data.topic}</h2>
        <span className={`pill ${STATUS[data.status]?.[1] ?? ""}`}>{STATUS[data.status]?.[0] ?? data.status}</span>
      </div>
      <div className="st-meta">
        <span><b>{data.firstName} {data.lastName}</b> · <a href={`mailto:${data.email}`}>{data.email}</a>{data.phone && <> · {data.phone}</>}</span>
        {admin && <span>{data.hotel ?? "—"}{data.hotelCode && ` (${data.hotelCode})`}</span>}
        <span className="muted">Sent {when(data.createdAt)}</span>
      </div>

      <div className="msg msg-them"><div className="msg-who">{admin ? `${data.firstName} ${data.lastName}` : "You"}</div><div className="msg-body">{data.reason}</div></div>
      {data.hasScreenshot && (
        <a className="thread-shot" href={`/api/support/${id}/screenshot`} target="_blank" rel="noreferrer" title="Open full size">
          <img src={`/api/support/${id}/screenshot`} alt="Screenshot sent with the request" />
          <span>Open full size</span>
        </a>
      )}
      {data.adminNote && <div className="msg msg-support"><div className="msg-who">OnePMS note</div><div className="msg-body">{data.adminNote}</div></div>}
      {data.messages.map((m: any) => {
        const mine = admin ? m.fromSupport : !m.fromSupport;
        return (
          <div key={m.id} className={`msg ${m.fromSupport ? "msg-support" : "msg-them"} ${mine ? "msg-mine" : ""}`}>
            <div className="msg-who">{mine ? "You" : m.authorName} · <span className="muted">{when(m.createdAt)}</span></div>
            <div className="msg-body">{m.body}</div>
          </div>
        );
      })}

      {closed && !admin ? <div className="info-box">This request is closed. If you still need help, send a new one from the Support page.</div> : (
        <form className="thread-reply" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <textarea rows={4} value={reply} onChange={(e) => setReply(e.target.value)} maxLength={4000}
            placeholder={admin ? `Reply to ${data.firstName}… (also sent by email)` : "Write a reply…"}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } }} />
          <div className="action-row">
            <button className="btn primary" disabled={busy}><Send size={16} /> {busy ? "Sending…" : "Send reply"}</button>
            <small className="muted">Ctrl+Enter to send</small>
          </div>
        </form>
      )}
      {admin && (
        <div className="action-row" style={{ marginTop: 4 }}>
          {data.status !== "answered" && !closed && <button className="btn sm" onClick={() => setStatus("answered")}>Mark answered</button>}
          {closed ? <button className="btn sm" onClick={() => setStatus("open")}>Reopen</button> : <button className="btn sm" onClick={() => setStatus("closed")}>Close request</button>}
        </div>
      )}
    </div>
  );
}
