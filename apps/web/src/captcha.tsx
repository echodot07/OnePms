/**
 * Cloudflare Turnstile bot check for sign-in, sign-up, forgot password and the
 * website forms. Shows nothing at all while the server hasn't switched it on
 * (GET /api/public/captcha returns no site key). Usually it passes by itself
 * without the person clicking anything.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";

declare global {
  interface Window { turnstile?: { render: (el: HTMLElement, o: Record<string, unknown>) => string; reset: (id?: string) => void; remove: (id: string) => void } }
}

let siteKeyPromise: Promise<string | null> | null = null;
const siteKey = () => (siteKeyPromise ??= fetch("/api/public/captcha").then((r) => (r.ok ? r.json() : { siteKey: null })).then((j) => j.siteKey ?? null).catch(() => null));

let scriptPromise: Promise<void> | null = null;
const loadScript = () => (scriptPromise ??= new Promise<void>((ok, fail) => {
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  s.async = true;
  s.onload = () => ok();
  s.onerror = () => { scriptPromise = null; fail(new Error("The security check couldn't load. Check your connection and reload.")); };
  document.head.appendChild(s);
}));

/**
 * Returns [element, token, required, reset]. Put the element in the form,
 * send `token` as captchaToken, and call reset() after a failed submit
 * (each token works once).
 */
export function useCaptcha(): [ReactElement | null, string | undefined, boolean, () => void] {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const [key, setKey] = useState<string | null | undefined>(undefined);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { siteKey().then(setKey); }, []);
  useEffect(() => {
    if (!key || !box.current) return;
    let gone = false;
    loadScript().then(() => {
      if (gone || !box.current || !window.turnstile) return;
      const dark = document.documentElement.classList.contains("dark");
      widget.current = window.turnstile.render(box.current, {
        sitekey: key, theme: dark ? "dark" : "light", action: "onepms",
        callback: (t: string) => { setToken(t); setError(null); },
        "expired-callback": () => setToken(undefined),
        "error-callback": () => { setToken(undefined); setError("The security check didn't work. Reload the page and try again."); },
      });
    }).catch((e) => setError(e.message));
    return () => { gone = true; if (widget.current) window.turnstile?.remove(widget.current); widget.current = null; };
  }, [key]);
  const reset = () => { setToken(undefined); if (widget.current) window.turnstile?.reset(widget.current); };
  const el = key ? <div><div ref={box} aria-label="Security check" />{error && <div className="form-error" role="alert">{error}</div>}</div> : null;
  return [el, token, !!key, reset];
}
