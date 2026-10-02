import { flushSync } from "react-dom";
import { useCallback, useEffect, useState, type ComponentType } from "react";
import {
  BadgeDollarSign, BedDouble, CalendarDays, CalendarRange, ChartColumn, LayoutDashboard, Menu, Moon, MoonStar, Receipt,
  Landmark, RefreshCcw, ScrollText, Settings as SettingsIcon, SlidersHorizontal, Sparkles, Sun, Upload, Users, UsersRound, Wrench, TrendingUp,
  LifeBuoy, Lock, PanelLeftClose, PanelLeftOpen, Wallet, ListChecks, Zap, Siren,
} from "lucide-react";
import { api, dollars, longDate, SIGNED_OUT_EVENT, type Me } from "./api";
import { Field, MeCtx, useLoad, useMe, useToast } from "./ui";
import { ForcedPasswordChange, Login, Setup, Signup, SuperAdminSetup } from "./pages/Auth";
import { PlatformConsole } from "./pages/Platform";
import { ChannelManager } from "./pages/ChannelManager";
import { RoomRack } from "./pages/RoomRack";
import { Settings } from "./pages/Settings";
import { BillingBanner } from "./pages/Billing";
import { Groups } from "./pages/Groups";
import { Revenue } from "./pages/Revenue";
import { History } from "./pages/History";
import { Reservations } from "./pages/Reservations";
import { NightAudit } from "./pages/NightAudit";
import { Payments } from "./pages/Payments";
import { ForcedMfaSetup } from "./pages/Mfa";
import { Housekeeping } from "./pages/Housekeeping";
import { Maintenance } from "./pages/Maintenance";
import { Reports } from "./pages/Reports";
import { Guests } from "./pages/Guests";
import { Availability, RatesCalendar } from "./pages/Calendars";
import { Import } from "./pages/Import";
import { Bell } from "./pages/Bell";
import { Dashboard } from "./pages/Dashboard";
import { Settlement } from "./pages/Settlement";
import { PhoneCapture } from "./pages/PhoneCapture";
import { StationPicker } from "./pages/FrontDesk";
import { Support } from "./pages/Support";
import { Tasks } from "./pages/Tasks";
import { Automations } from "./pages/Automations";
import { Emergency } from "./pages/Emergency";

type NavItem = { id: string; label: string; ico: ComponentType<{ size?: number; strokeWidth?: number }>; perm?: string; ready?: boolean; group?: string };

const NAV: NavItem[] = [
  { id: "dashboard", label: "Dashboard", ico: LayoutDashboard, ready: true, group: "Front desk" },
  { id: "reservations", label: "Reservations", ico: CalendarDays, ready: true, perm: "reservation.view" },
  { id: "guests", label: "Guests", ico: Users, ready: true, perm: "guest.view" },
  { id: "rooms", label: "Room Rack", ico: BedDouble, ready: true },
  { id: "availability", label: "Availability", ico: CalendarRange, ready: true, perm: "rate.view" },
  { id: "rates", label: "Rates & Restrictions", ico: BadgeDollarSign, ready: true, perm: "rate.view" },
  { id: "folios", label: "Folios & Payments", ico: Receipt, ready: true, perm: "folio.view" },
  { id: "channels", label: "Channel Manager", ico: RefreshCcw, ready: true, perm: "rate.view", group: "Sales" },
  { id: "revenue", label: "Revenue", ico: TrendingUp, ready: true, perm: "rate.view" },
  { id: "groups", label: "Groups & Companies", ico: UsersRound, ready: true, perm: "reservation.view" },
  { id: "tasks", label: "Task Center", ico: ListChecks, group: "Operations", ready: true, perm: "task.view" },
  { id: "emergency", label: "Emergency", ico: Siren, ready: true },
  { id: "housekeeping", label: "Housekeeping", ico: Sparkles, ready: true, perm: "housekeeping.view" },
  { id: "maintenance", label: "Maintenance", ico: Wrench, ready: true, perm: "maintenance.view" },
  { id: "audit", label: "Night Audit", ico: MoonStar, ready: true, perm: "night_audit.run" },
  { id: "reports", label: "Reports", ico: ChartColumn, group: "Management", ready: true, perm: "report.view" },
  { id: "automations", label: "Automations", ico: Zap, ready: true, perm: "automation.manage" },
  { id: "settlement", label: "Settlement", ico: Landmark, ready: true, perm: "settlement.view" },
  { id: "import", label: "PMS Import", ico: Upload, ready: true, perm: "data.import" },
  { id: "settings", label: "Administration", ico: SettingsIcon, ready: true },
  { id: "history", label: "Change History", ico: ScrollText, ready: true, perm: "audit_log.view" },
  { id: "support", label: "Support", ico: LifeBuoy, ready: true, group: "Help" },
];

function useHashRoute() {
  const read = () => window.location.hash.replace(/^#\/?/, "") || "dashboard";
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const h = () => setRoute(read());
    window.addEventListener("hashchange", h);
    return () => window.removeEventListener("hashchange", h);
  }, []);
  return route;
}

export function App() {
  const [state, setState] = useState<"loading" | "setup" | "superadmin-setup" | "login" | "signup" | "in">(window.location.hash.startsWith("#/signup") ? "signup" : "loading");
  const [me, setMe] = useState<Me | null>(null);
  const [adminSetup, setAdminSetup] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // The phone's one-time capture page works without signing in.
  const capture = window.location.hash.match(/^#\/capture\/([\w-]{40,50})$/);

  const load = useCallback(async () => {
    try {
      setMe(await api<Me>("GET", "/me"));
      setState("in");
    } catch {
      const { needsSetup, needsSuperAdmin, hasUsers } = await api<{ needsSetup: boolean; needsSuperAdmin: boolean; hasUsers: boolean }>("GET", "/setup/status");
      setAdminSetup(needsSuperAdmin);
      // A brand-new server starts with the Super Admin; where hotel staff already exist, sign-in stays first.
      setState((cur) => (cur === "signup" ? cur : needsSuperAdmin && !hasUsers ? "superadmin-setup" : needsSetup ? "setup" : "login"));
    }
  }, []);
  useEffect(() => { if (!capture && state !== "signup") load(); }, [load, capture]); // eslint-disable-line react-hooks/exhaustive-deps
  // The server ended this sign-in (no activity for a while, signed out from another device, or 12 hours passed).
  useEffect(() => {
    const out = () => { if (state !== "in") return; setMe(null); setState("login"); setNotice("You were signed out because OnePMS wasn't used for a while, or you signed out from another device. Sign in again to continue."); };
    window.addEventListener(SIGNED_OUT_EVENT, out);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, out);
  }, [state]);

  if (capture) return <PhoneCapture token={capture[1]!} />;
  if (state === "loading") return null;
  if (state === "signup") return <Signup onBack={() => { window.location.hash = "#/"; setState("login"); load(); }} />;
  if (state === "superadmin-setup") return <SuperAdminSetup onDone={load} />;
  if (state === "setup") return <Setup onDone={load} />;
  if (state === "login" || !me) return <Login notice={notice} onDone={() => { setNotice(null); load(); }} onSignup={() => { window.location.hash = "#/signup"; setState("signup"); }} onSuperAdminSetup={adminSetup ? () => setState("superadmin-setup") : undefined} />;

  const signOut = async () => { await api("POST", "/auth/logout", {}).catch(() => {}); setMe(null); setState("login"); };
  if (me.mustChangePassword) return <ForcedPasswordChange onDone={load} onSignOut={signOut} />;
  if (me.superAdmin) return <PlatformConsole me={me} onSignOut={signOut} />;
  if (me.mfaSetupRequired) return <ForcedMfaSetup name={me.user.displayName} onDone={load} onSignOut={signOut} />;

  const can = (p: string) => me.permissions.includes(p);
  return (
    <MeCtx.Provider value={{ me, can, reload: load }}>
      <Shell onSignOut={() => { setMe(null); setState("login"); }} />
    </MeCtx.Provider>
  );
}

function Shell({ onSignOut }: { onSignOut: () => void }) {
  const route = useHashRoute();
  const [section, sub] = route.split("/") as [string, string | undefined];
  const [menuOpen, setMenuOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const toggleDark = () => {
    const next = !dark;
    const root = document.documentElement;
    // Switch every color at the same instant (no per-button fades), then cross-fade the whole screen once.
    const apply = () => {
      root.classList.add("theme-switching");
      root.classList.toggle("dark", next);
      flushSync(() => setDark(next));
      void root.offsetWidth;
      requestAnimationFrame(() => root.classList.remove("theme-switching"));
    };
    const vt = (document as any).startViewTransition;
    if (vt && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) vt.call(document, apply); else apply();
    try { localStorage.setItem("onepms.theme", next ? "dark" : "light"); } catch { /* private mode */ }
  };
  const toast = useToast();
  const { me, can } = useMe();

  useEffect(() => setMenuOpen(false), [route]);

  const signOut = async () => {
    await api("POST", "/auth/logout", {});
    toast("Signed out");
    onSignOut();
  };

  const initials = me.user.displayName.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  const item = NAV.find((n) => n.id === section);

  // The person's own menu: pages they chose to hide, and the menu folded away (saved on their account).
  const [prefs, setPrefs] = useState<NonNullable<Me["prefs"]>>(me.prefs ?? {});
  const [customize, setCustomize] = useState(false);
  const savePrefs = async (patch: NonNullable<Me["prefs"]>) => {
    setPrefs((p) => ({ ...p, ...patch }));
    try { await api("PUT", "/me/preferences", patch); } catch (e: any) { toast(e.message, "error"); }
  };
  const hidden = new Set(prefs.navHidden ?? []);
  const allowed = NAV.filter((n) => !n.perm || can(n.perm));
  const shown = allowed.filter((n) => !hidden.has(n.id) || n.id === section || LOCKED.has(n.id));
  const toggleMenu = () => (window.matchMedia("(max-width: 900px)").matches ? setMenuOpen(true) : savePrefs({ navCollapsed: !prefs.navCollapsed }));

  return (
    <div className={`app ${prefs.navCollapsed ? "nav-off" : ""}`}>
      <aside className={`sidebar ${menuOpen ? "mobile-open" : ""}`}>
        <div className="brand"><div className="brandmark">1P</div><div><b>OnePMS</b><small>Hotel Operations</small></div></div>
        <nav>
          {shown.map((n, i) => {
            // A group title goes above the first page still shown from that group.
            const group = groupOf(allowed, n);
            const showGroup = group && (i === 0 || groupOf(allowed, shown[i - 1]!) !== group);
            return (
              <div key={n.id} style={{ display: "contents" }}>
                {showGroup && <div className="nav-group">{group}</div>}
                <a className={`nav-item ${section === n.id ? "active" : ""} ${n.ready ? "" : "soon"}`} href={`#/${n.id}`}>
                  <span className="ico"><n.ico size={18} strokeWidth={1.8} /></span>{n.label}{!n.ready && <em className="soon-tag">Soon</em>}
                </a>
              </div>
            );
          })}
          <button type="button" className="nav-item nav-customize" onClick={() => setCustomize(true)}>
            <span className="ico"><SlidersHorizontal size={18} strokeWidth={1.8} /></span>Customize menu
          </button>
        </nav>
      </aside>
      {customize && <MenuCustomize items={allowed} hidden={hidden} onClose={() => setCustomize(false)} onSave={(navHidden) => { savePrefs({ navHidden }); setCustomize(false); toast("Menu saved"); }} />}
      <DrawerGate route={route} onSignOut={signOut} />
      {menuOpen && <div className="scrim mobile-only" onClick={() => setMenuOpen(false)} />}
      <main className="main">
        <header className="topbar">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <button className="icon-btn menu-toggle" onClick={toggleMenu} aria-label={prefs.navCollapsed ? "Show menu" : "Hide menu"} title={prefs.navCollapsed ? "Show menu" : "Hide menu"}>
              <span className="desktop-only">{prefs.navCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}</span>
              <span className="phone-only"><Menu size={18} /></span>
            </button>
            <div className="property"><b>{me.property.name}</b><span>Business date · {longDate(me.businessDate)}</span></div>
          </div>
          <div className="toptools">
            <button className="icon-btn" onClick={toggleDark} aria-label={dark ? "Light mode" : "Dark mode"} title={dark ? "Light mode" : "Dark mode"}>{dark ? <Sun size={18} /> : <Moon size={18} />}</button>
            <CrsLight />
            <StationPicker />
            <Bell />
            <div style={{ position: "relative" }}>
              <button className="avatar" onClick={() => setProfileOpen((v) => !v)} aria-label="Account">{initials}</button>
              {profileOpen && (
                <div className="menu-pop" onMouseLeave={() => setProfileOpen(false)}>
                  <b>{me.user.displayName}</b>
                  <small>{me.user.email} · {me.role}</small>
                  <a href="#/settings/account" onClick={() => setProfileOpen(false)}>My password</a>
                  <button onClick={signOut}>Sign out</button>
                </div>
              )}
            </div>
          </div>
        </header>
        <div className="content">
          <BillingBanner />
          {section === "dashboard" && (can("reservation.view") ? <Dashboard /> : <RoomRack />)}
          {section === "rooms" && <RoomRack />}
          {section === "reservations" && can("reservation.view") && <Reservations sub={sub} />}
          {section === "audit" && can("night_audit.run") && <NightAudit />}
          {section === "folios" && can("folio.view") && <Payments />}
          {section === "tasks" && can("task.view") && <Tasks />}
          {section === "emergency" && <Emergency />}
          {section === "automations" && can("automation.manage") && <Automations />}
          {section === "housekeeping" && can("housekeeping.view") && <Housekeeping />}
          {section === "maintenance" && can("maintenance.view") && <Maintenance />}
          {section === "reports" && can("report.view") && <Reports tab={sub} />}
          {section === "guests" && can("guest.view") && <Guests sub={sub} />}
          {section === "groups" && can("reservation.view") && <Groups sub={sub} />}
          {section === "availability" && can("rate.view") && <Availability tab={sub} />}
          {section === "rates" && can("rate.view") && <RatesCalendar />}
          {section === "channels" && can("rate.view") && <ChannelManager />}
          {section === "revenue" && can("rate.view") && <Revenue />}
          {section === "import" && can("data.import") && <Import sub={sub} />}
          {section === "settlement" && can("settlement.view") && <Settlement tab={sub} />}
          {section === "settings" && <Settings tab={sub} />}
          {section === "history" && can("audit_log.view") && <History />}
          {section === "support" && <Support />}
          {item && !item.ready && <ComingSoon label={item.label} />}
          {!item && <ComingSoon label="Page not found" />}
        </div>
      </main>
    </div>
  );
}

/** Always in the menu: the start page, Administration (where everything else is set up) and Support. */
const LOCKED = new Set(["dashboard", "settings", "support"]);
const groupOf = (items: NavItem[], n: NavItem) => {
  let g: string | undefined;
  for (const x of items) { if (x.group) g = x.group; if (x === n) break; }
  return g;
};

/** Pick which pages show in your own side menu. */
function MenuCustomize({ items, hidden, onClose, onSave }: { items: NavItem[]; hidden: Set<string>; onClose: () => void; onSave: (navHidden: string[]) => void }) {
  const [off, setOff] = useState(() => new Set(hidden));
  const flip = (id: string) => setOff((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  // Same sections as the side menu.
  const sections = items.reduce<{ group: string; list: NavItem[] }[]>((out, n) => {
    const g = groupOf(items, n) ?? "Pages";
    const last = out.at(-1);
    if (last?.group === g) last.list.push(n); else out.push({ group: g, list: [n] });
    return out;
  }, []);
  const shown = items.filter((n) => LOCKED.has(n.id) || !off.has(n.id)).length;
  return (
    <div className="dlg-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="dlg menu-dlg" role="dialog" aria-modal="true" aria-labelledby="menu-cust" onSubmit={(e) => { e.preventDefault(); onSave([...off].filter((id) => items.some((n) => n.id === id))); }}>
        <div className="menu-dlg-head">
          <span className="menu-dlg-ico"><SlidersHorizontal size={18} /></span>
          <div><h2 id="menu-cust">Customize your menu</h2><div className="dlg-msg">Pick the pages for your side menu. Only you see this; everyone keeps their own.</div></div>
        </div>
        <div className="menu-sections">
          {sections.map((sec) => (
            <section key={sec.group}>
              <h3>{sec.group}</h3>
              <div className="menu-tiles">
                {sec.list.map((n) => {
                  const locked = LOCKED.has(n.id);
                  const on = locked || !off.has(n.id);
                  return (
                    <label key={n.id} className={`menu-tile ${on ? "on" : ""} ${locked ? "locked" : ""}`} title={locked ? "Always in the menu" : undefined}>
                      <input type="checkbox" checked={on} disabled={locked} onChange={() => flip(n.id)} />
                      <span className="mt-ico"><n.ico size={17} strokeWidth={1.8} /></span>
                      <span className="mt-label">{n.label}</span>
                      {locked && <Lock size={13} className="mt-lock" aria-label="Always shown" />}
                    </label>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
        <div className="dlg-actions">
          <span className="menu-count">{shown} of {items.length} shown</span>
          <button type="button" className="btn" style={{ marginRight: "auto" }} onClick={() => setOff(new Set())}>Show all</button>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">Save</button>
        </div>
      </form>
    </div>
  );
}

/**
 * After night audit (a new business day), staff who take cash must open
 * their drawer before doing anything else. The hotel picks the rule in
 * Administration → Shift close settings (after night audit / always / off).
 */
function DrawerGate({ route, onSignOut }: { route: string; onSignOut: () => void }) {
  const { data, reload } = useLoad<{ required: boolean; businessDate?: string; drawerName?: string; openingFloatCents?: number }>("/cash-shift/required", [route]);
  const toast = useToast();
  const [f, setF] = useState<{ drawer: string; float: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = setInterval(reload, 60_000);
    window.addEventListener("onepms:drawer-check", reload);
    return () => { clearInterval(t); window.removeEventListener("onepms:drawer-check", reload); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data?.required) return null;
  const v = f ?? { drawer: data.drawerName ?? "Front Desk 1", float: ((data.openingFloatCents ?? 0) / 100).toFixed(2) };
  const open = async () => {
    const cents = Math.round(Number(v.float) * 100);
    if (!v.drawer.trim() || !Number.isFinite(cents) || cents < 0) return toast("Enter the drawer name and the starting cash", "error");
    setBusy(true);
    try {
      await api("POST", "/cash-shift/open", { drawerName: v.drawer.trim(), openingFloatCents: cents });
      toast("Drawer opened");
      setF(null);
      reload();
      window.dispatchEvent(new Event("onepms:drawer-opened"));
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  return (
    <div className="dlg-scrim drawer-gate">
      <form className="dlg" role="dialog" aria-modal="true" aria-labelledby="drawer-gate" onSubmit={(e) => { e.preventDefault(); open(); }}>
        <h2 id="drawer-gate"><Wallet size={20} style={{ verticalAlign: -4 }} /> Open your cash drawer</h2>
        <div className="dlg-msg">
          {data.businessDate ? <>The business day is now <b>{longDate(data.businessDate)}</b>. </> : null}
          Count the cash in your drawer and open it before you continue.
        </div>
        <div className="form-grid cols-2">
          <Field label="Drawer"><input autoFocus value={v.drawer} onChange={(e) => setF({ ...v, drawer: e.target.value })} maxLength={40} required /></Field>
          <Field label="Starting cash ($)" hint={data.openingFloatCents ? `Last time: ${dollars(data.openingFloatCents)}` : undefined}>
            <input type="number" min={0} step="0.01" value={v.float} onChange={(e) => setF({ ...v, float: e.target.value })} required />
          </Field>
        </div>
        <div className="dlg-actions">
          <button type="button" className="btn" onClick={onSignOut}>Sign out</button>
          <button type="submit" className="btn primary" disabled={busy}>{busy ? "Opening…" : "Open drawer"}</button>
        </div>
      </form>
    </div>
  );
}

function ComingSoon({ label }: { label: string }) {
  return (
    <div className="panel">
      <div className="empty-note">
        <span className="big">🛠️</span>
        <b>{label}</b> isn't connected to the real database yet.<br />
        It's still available in the demo (test prototype) while we build it.
      </div>
    </div>
  );
}

/** Green = CRS (SHR) connected; red = offline. Changes wait in the queue until it's connected. */
function CrsLight() {
  const { data, reload } = useLoad<{ crs: string; connected: boolean; waiting: number; note: string }>("/crs/status");
  useEffect(() => { const t = setInterval(reload, 60_000); return () => clearInterval(t); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return null;
  const tip = `${data.crs}: ${data.connected ? "online" : "offline"}. ${data.note}${data.waiting ? ` ${data.waiting} change${data.waiting === 1 ? "" : "s"} waiting to send.` : ""}`;
  return (
    <span className={`crs-light ${data.connected ? "on" : "off"}`} title={tip} aria-label={tip}>
      <i /><span className="crs-text">CRS {data.connected ? "online" : "offline"}{!data.connected && data.waiting > 0 && <small> · {data.waiting} waiting</small>}</span>
    </span>
  );
}
