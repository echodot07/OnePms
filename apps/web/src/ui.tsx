import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, type Me } from "./api";

// ---------------------------------------------------------------- Toast
const ToastCtx = createContext<(msg: string, kind?: "ok" | "error") => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [t, setT] = useState<{ msg: string; kind: string; id: number } | null>(null);
  const show = useCallback((msg: string, kind: "ok" | "error" = "ok") => setT({ msg, kind, id: Date.now() }), []);
  useEffect(() => {
    if (!t) return;
    const h = setTimeout(() => setT(null), t.kind === "error" ? 6000 : 2800);
    return () => clearTimeout(h);
  }, [t]);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div className={`toast ${t ? "show" : ""} ${t?.kind === "error" ? "toast-error" : ""}`} role="status">{t?.msg}</div>
    </ToastCtx.Provider>
  );
}

// ---------------------------------------------------------------- Dialog (replaces the browser's confirm / prompt)
type DialogOpts = {
  title: string;
  message?: ReactNode;
  ok?: string;
  cancel?: string;
  danger?: boolean;
  /** Ask for text: shows a box and resolves with what was typed. */
  input?: { label?: string; placeholder?: string; multiline?: boolean; required?: boolean };
};
type DialogApi = { confirm: (o: DialogOpts) => Promise<boolean>; ask: (o: DialogOpts) => Promise<string | null> };
const DialogCtx = createContext<DialogApi>({ confirm: async () => false, ask: async () => null });
export const useDialog = () => useContext(DialogCtx);

export function DialogProvider({ children }: { children: ReactNode }) {
  const [d, setD] = useState<(DialogOpts & { done: (v: string | null) => void }) | null>(null);
  const [text, setText] = useState("");
  const open = useCallback((o: DialogOpts) => new Promise<string | null>((done) => { setText(""); setD({ ...o, done }); }), []);
  const api = useMemo<DialogApi>(() => ({
    confirm: async (o) => (await open(o)) !== null,
    ask: (o) => open({ ...o, input: o.input ?? {} }),
  }), [open]);
  const close = (v: string | null) => { d?.done(v); setD(null); };
  const needText = !!d?.input && d.input.required !== false;
  const canOk = !needText || text.trim() !== "";
  const submit = () => { if (canOk) close(d?.input ? text.trim() : ""); };
  useEffect(() => {
    if (!d) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(null); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  return (
    <DialogCtx.Provider value={api}>
      {children}
      {d && (
        <div className="dlg-scrim" onMouseDown={(e) => e.target === e.currentTarget && close(null)}>
          <form className="dlg" role="dialog" aria-modal="true" aria-labelledby="dlg-title" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <h2 id="dlg-title">{d.title}</h2>
            {d.message && <div className="dlg-msg">{d.message}</div>}
            {d.input && (
              <label className="dlg-field">
                {d.input.label && <span>{d.input.label}</span>}
                {d.input.multiline
                  ? <textarea autoFocus rows={3} value={text} placeholder={d.input.placeholder} onChange={(e) => setText(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } }} />
                  : <input autoFocus value={text} placeholder={d.input.placeholder} onChange={(e) => setText(e.target.value)} />}
              </label>
            )}
            <div className="dlg-actions">
              <button type="button" className="btn" onClick={() => close(null)} autoFocus={!d.input}>{d.cancel ?? "Cancel"}</button>
              <button type="submit" className={`btn ${d.danger ? "danger" : "primary"}`} disabled={!canOk}>{d.ok ?? "OK"}</button>
            </div>
          </form>
        </div>
      )}
    </DialogCtx.Provider>
  );
}

// ---------------------------------------------------------------- Signed-in user
export const MeCtx = createContext<{ me: Me; can: (p: string) => boolean; reload: () => void } | null>(null);
export const useMe = () => useContext(MeCtx)!;

// ---------------------------------------------------------------- Data loading
export function useLoad<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    api<T>("GET", path).then((d) => alive && (setData(d), setError(null))).catch((e) => alive && setError(e.message));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, n, ...deps]);
  return { data, error, reload: () => setN((x) => x + 1), setData };
}

// ---------------------------------------------------------------- Small pieces
export function PageHead({ eyebrow, title, sub, actions }: { eyebrow: string; title: string; sub?: string; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>
      {actions && <div className="head-actions">{actions}</div>}
    </div>
  );
}

export function Field({ label, children, hint, wide }: { label: string; children: ReactNode; hint?: string; wide?: boolean }) {
  return (
    <div className={`field ${wide ? "wide" : ""}`}>
      <label>{label}</label>
      {children}
      {hint && <small className="hint">{hint}</small>}
    </div>
  );
}

export function Switch({ on, onChange, disabled, label }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      className={`switch ${on ? "on" : ""}`} onClick={() => onChange(!on)} />
  );
}

export function Loading({ error }: { error?: string | null }) {
  return <div className="empty-note">{error ? <><span className="big">⚠️</span>{error}</> : "Loading…"}</div>;
}

export function Sheet({ open, onClose, children, wide }: { open: boolean; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <>
      {open && <div className="scrim" onClick={onClose} />}
      <aside className={`sheet ${open ? "open" : ""} ${wide ? "wide" : ""}`} aria-hidden={!open}>
        {open && <button className="icon-btn sheet-close" onClick={onClose} aria-label="Close">✕</button>}
        {open && children}
      </aside>
    </>
  );
}
