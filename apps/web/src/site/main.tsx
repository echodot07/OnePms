/**
 * The OnePMS website: landing page and legal pages, at "/" for visitors and
 * at /privacy, /terms … (see SITE_PATHS in the API). No sign-in, no
 * tracking: no analytics or advertising scripts, and the only thing kept in
 * the browser is the visitor's own choices (theme, cookie choice).
 */
import { StrictMode, createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Menu, Moon, Sun, X, Info } from "lucide-react";
import "../fonts.css";
import "./site.css";
import { Landing } from "./Landing";
import { LegalPage, LEGAL_PAGES } from "./legal";
import { ContactPage, PrivacyRequestPage, StatusPage } from "./forms";

// Links made for the app (phone ID capture, signing pages) start with "#/": send them to the app.
if (location.hash.startsWith("#/")) location.replace(`/login${location.hash}`);

export type Site = {
  brandName: string; legalName: string; address: string; contactEmail: string; privacyEmail: string; phone: string;
  governingState: string; pricingHeadline: string; pricingDetail: string; refundFirstDays: number; policyDate: string; statusNote: string;
};
const FALLBACK: Site = {
  brandName: "OnePMS", legalName: "", address: "", contactEmail: "", privacyEmail: "", phone: "", governingState: "",
  pricingHeadline: "One monthly price per hotel", pricingDetail: "", refundFirstDays: 0, policyDate: "2026-10-01", statusNote: "",
};
const SiteCtx = createContext<Site>(FALLBACK);
export const useSite = () => useContext(SiteCtx);

/** Saved choices on this device only. Private browsing may block storage: the page still works. */
export const store = {
  get(k: string) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* not saved */ } },
};

// Same theme as the app: saved choice, else the computer's setting.
const savedTheme = store.get("onepms.theme");
document.documentElement.classList.toggle("dark", savedTheme ? savedTheme === "dark" : window.matchMedia?.("(prefers-color-scheme: dark)").matches);

/** In-site navigation without a full page load. */
export function go(to: string) {
  const [path, hash] = to.split("#");
  if (path && path !== location.pathname) { history.pushState(null, "", to); window.dispatchEvent(new Event("popstate")); }
  if (hash) requestAnimationFrame(() => document.getElementById(hash)?.scrollIntoView());
  else if (path) window.scrollTo(0, 0);
}
export function A({ to, children, className, ...rest }: { to: string; children: ReactNode; className?: string; "aria-current"?: "page" }) {
  return <a href={to} className={className} {...rest} onClick={(e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault(); go(to);
  }}>{children}</a>;
}

function usePath() {
  const [path, setPath] = useState(location.pathname.replace(/\/+$/, "") || "/");
  useEffect(() => {
    const h = () => setPath(location.pathname.replace(/\/+$/, "") || "/");
    window.addEventListener("popstate", h);
    return () => window.removeEventListener("popstate", h);
  }, []);
  return path;
}

function Header() {
  const [open, setOpen] = useState(false);
  const [dark, setDark] = useState(document.documentElement.classList.contains("dark"));
  const site = useSite();
  const toggle = () => { const d = !dark; setDark(d); document.documentElement.classList.toggle("dark", d); store.set("onepms.theme", d ? "dark" : "light"); };
  const nav: [string, string][] = [["/#demo", "Live demo"], ["/#features", "Features"], ["/#why", "Why us"], ["/#pricing", "Pricing"], ["/legal", "Terms & privacy"]];
  return (
    <header className="site-header">
      <div className="wrap">
        <A to="/" className="logo"><span className="logo-mark" aria-hidden="true">1P</span>{site.brandName}</A>
        <nav className={`nav ${open ? "open" : ""}`} id="site-nav" aria-label="Main">
          {nav.map(([to, label]) => <A key={to} to={to}>{label}</A>)}
        </nav>
        <div className="header-actions">
          <button className="btn ghost icon-btn" onClick={toggle} aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}>{dark ? <Sun size={18} /> : <Moon size={18} />}</button>
          <a className="btn ghost hide-sm" href="/login">Log in</a>
          <a className="btn primary" href="/login#/signup">Register</a>
          <button className="btn ghost icon-btn menu-btn" aria-expanded={open} aria-controls="site-nav" aria-label="Menu" onClick={() => setOpen(!open)}>{open ? <X size={20} /> : <Menu size={20} />}</button>
        </div>
      </div>
    </header>
  );
}

function Footer({ onCookies }: { onCookies: () => void }) {
  const site = useSite();
  const year = new Date().getFullYear();
  const owner = site.legalName || site.brandName;
  return (
    <footer className="site-footer">
      <div className="wrap">
        <div className="footer-grid">
          <div>
            <A to="/" className="logo"><span className="logo-mark" aria-hidden="true">1P</span>{site.brandName}</A>
            <p style={{ marginTop: 12 }}>Hotel management in one simple screen.</p>
            <address style={{ fontStyle: "normal" }}>
              {site.legalName && <div>{site.legalName}</div>}
              {site.address && <div>{site.address}</div>}
              {site.contactEmail && <div><a href={`mailto:${site.contactEmail}`}>{site.contactEmail}</a></div>}
              {site.phone && <div><a href={`tel:${site.phone.replace(/[^\d+]/g, "")}`}>{site.phone}</a></div>}
            </address>
          </div>
          <div>
            <h2>Product</h2>
            <ul>
              <li><A to="/#features">Features</A></li>
              <li><A to="/#roadmap">What's coming</A></li>
              <li><A to="/#pricing">Pricing</A></li>
              <li><A to="/security">Security</A></li>
              <li><A to="/status">System status</A></li>
            </ul>
          </div>
          <div>
            <h2>Legal</h2>
            <ul>
              <li><A to="/privacy">Privacy policy</A></li>
              <li><A to="/terms">Terms of service</A></li>
              <li><A to="/refunds">Refund & cancellation</A></li>
              <li><A to="/cookies">Cookie policy</A></li>
              <li><A to="/data">Data we collect & keep</A></li>
              <li><A to="/acceptable-use">Acceptable use</A></li>
            </ul>
          </div>
          <div>
            <h2>Help</h2>
            <ul>
              <li><A to="/contact">Contact us</A></li>
              <li><A to="/privacy-request">Privacy request</A></li>
              <li><A to="/accessibility">Accessibility</A></li>
              <li><button className="linkish" onClick={onCookies}>Cookie settings</button></li>
              <li><a href="/login">Log in</a></li>
            </ul>
          </div>
        </div>
        <div className="footer-bottom">
          <span>© {year} {owner}. All rights reserved.</span>
          <span>{site.brandName} isn't affiliated with or endorsed by Shift4, SHR, Expedia, Booking.com or Jonas Chorum. Their names belong to their owners.</span>
        </div>
      </div>
    </footer>
  );
}

// ---------------------------------------------------------------- Cookie consent

const CONSENT_KEY = "onepms.cookie-consent";
/** Raise when the cookie list changes so everyone is asked again. */
const CONSENT_VERSION = 1;
type Consent = { v: number; at: string; analytics: boolean; marketing: boolean };
const readConsent = (): Consent | null => { try { const c = JSON.parse(store.get(CONSENT_KEY) ?? "null"); return c?.v === CONSENT_VERSION ? c : null; } catch { return null; } };

function CookieBanner({ onSettings, onDone }: { onSettings: () => void; onDone: () => void }) {
  const save = (all: boolean) => { store.set(CONSENT_KEY, JSON.stringify({ v: CONSENT_VERSION, at: new Date().toISOString(), analytics: all, marketing: all } satisfies Consent)); onDone(); };
  return (
    <div className="cookie-banner" role="region" aria-label="Cookie notice">
      <h2>Cookies on this site</h2>
      <p>We only use the cookies OnePMS needs to work, such as keeping you signed in. We don't use advertising or tracking cookies. You can change this any time under Cookie settings. <A to="/cookies">Cookie policy</A></p>
      <div className="cookie-actions">
        <button className="btn primary sm" onClick={() => save(false)}>Only essential</button>
        <button className="btn sm" onClick={() => save(true)}>Accept all</button>
        <button className="btn ghost sm" onClick={onSettings}>Cookie settings</button>
      </div>
    </div>
  );
}

function CookieSettings({ onClose }: { onClose: () => void }) {
  const prev = readConsent();
  const [analytics, setAnalytics] = useState(prev?.analytics ?? false);
  const [marketing, setMarketing] = useState(prev?.marketing ?? false);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    document.getElementById("cookie-title")?.focus();
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const save = () => { store.set(CONSENT_KEY, JSON.stringify({ v: CONSENT_VERSION, at: new Date().toISOString(), analytics, marketing } satisfies Consent)); onClose(); };
  const row = (id: string, title: string, text: string, on: boolean, set?: (v: boolean) => void) => (
    <div className="pref">
      <div><b id={`${id}-l`}>{title}</b><p>{text}</p></div>
      <label className="switch"><input type="checkbox" aria-labelledby={`${id}-l`} checked={on} disabled={!set} onChange={(e) => set?.(e.target.checked)} /><span /></label>
    </div>
  );
  return (
    <div className="modal-back" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="cookie-title">
        <h2 id="cookie-title" tabIndex={-1}>Cookie settings</h2>
        <p style={{ color: "var(--text-secondary)", fontSize: 15 }}>Choose what this site may use on your device. Essential cookies can't be switched off because sign-in doesn't work without them.</p>
        {row("c-ess", "Essential", "Keeps you signed in and protects forms from misuse. Always on.", true)}
        {row("c-an", "Analytics", "Helps us see which pages are used. We don't use any analytics today, so this changes nothing yet; if we add one, we'll ask first.", analytics, setAnalytics)}
        {row("c-mk", "Marketing", "Advertising and tracking. We don't use any. Switched off unless you turn it on.", marketing, setMarketing)}
        <div className="cookie-actions" style={{ marginTop: 16 }}>
          <button className="btn primary" onClick={save}>Save my choices</button>
          <button className="btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- App

function NotFound() {
  return (
    <main id="main" className="doc"><div className="wrap"><div className="doc-body">
      <h1>Page not found</h1>
      <p>That page doesn't exist. <A to="/">Go to the home page</A>.</p>
    </div></div></main>
  );
}

function SiteApp() {
  const path = usePath();
  const [site, setSite] = useState<Site>(FALLBACK);
  const [banner, setBanner] = useState(() => !readConsent());
  const [prefs, setPrefs] = useState(false);
  useEffect(() => { fetch("/api/public/site").then((r) => (r.ok ? r.json() : null)).then((s) => s && setSite({ ...FALLBACK, ...s })).catch(() => {}); }, []);
  useEffect(() => {
    const titles: Record<string, string> = { "/": `${site.brandName} — Run your whole hotel from one screen`, ...Object.fromEntries(LEGAL_PAGES.map((p) => [p.path, `${p.title} — ${site.brandName}`])),
      "/contact": `Contact us — ${site.brandName}`, "/privacy-request": `Privacy request — ${site.brandName}`, "/status": `System status — ${site.brandName}` };
    document.title = titles[path] ?? `${site.brandName}`;
    document.getElementById("main")?.focus({ preventScroll: true });
  }, [path, site.brandName]);
  const legal = LEGAL_PAGES.find((p) => p.path === path);
  // Vite serves the public entry directly at /site.html during local review;
  // production rewrites / and /welcome to the same file.
  const page = path === "/" || path === "/welcome" || path === "/site.html" ? <Landing />
    : legal ? <LegalPage page={legal} />
      : path === "/contact" ? <ContactPage />
        : path === "/privacy-request" ? <PrivacyRequestPage />
          : path === "/status" ? <StatusPage />
            : <NotFound />;
  return (
    <SiteCtx.Provider value={site}>
      <a className="skip" href="#main">Skip to content</a>
      {site.statusNote && <div className="notice-bar" role="status"><div className="wrap"><Info size={16} aria-hidden="true" /> {site.statusNote} <A to="/status">System status</A></div></div>}
      <Header />
      {page}
      <Footer onCookies={() => setPrefs(true)} />
      {banner && !prefs && <CookieBanner onSettings={() => setPrefs(true)} onDone={() => setBanner(false)} />}
      {prefs && <CookieSettings onClose={() => { setPrefs(false); setBanner(!readConsent()); }} />}
    </SiteCtx.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><SiteApp /></StrictMode>);
