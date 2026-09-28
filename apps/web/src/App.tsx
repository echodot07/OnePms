import { flushSync } from "react-dom";
import { useCallback, useEffect, useState, type ComponentType } from "react";
import {
  BadgeDollarSign, BedDouble, CalendarDays, CalendarRange, ChartColumn, LayoutDashboard, Menu, Moon, MoonStar, Receipt,
  Landmark, RefreshCcw, ScrollText, Settings as SettingsIcon, Sparkles, Sun, Upload, Users, UsersRound, Wrench, TrendingUp,
} from "lucide-react";
import { api, longDate, type Me } from "./api";
import { MeCtx, useLoad, useMe, useToast } from "./ui";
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

type NavItem = { id: string; label: string; ico: ComponentType<{ size?: number; strokeWidth?: number }>; perm?: string; ready?: boolean; group?: string };

const NAV: NavItem[] = [
  { id: "dashboard", label: "Dashboard", ico: LayoutDashboard, ready: true },
  { id: "rooms", label: "Room Rack", ico: BedDouble, ready: true },
  { id: "reservations", label: "Reservations", ico: CalendarDays, ready: true, perm: "reservation.view" },
  { id: "availability", label: "Availability", ico: CalendarRange, ready: true, perm: "rate.view" },
  { id: "rates", label: "Rates & Restrictions", ico: BadgeDollarSign, ready: true, perm: "rate.view" },
  { id: "channels", label: "Channel Manager", ico: RefreshCcw, ready: true, perm: "rate.view" },
  { id: "revenue", label: "Revenue", ico: TrendingUp, ready: true, perm: "rate.view" },
  { id: "guests", label: "Guests", ico: Users, ready: true, perm: "guest.view" },
  { id: "groups", label: "Groups & Companies", ico: UsersRound, ready: true, perm: "reservation.view" },
  { id: "folios", label: "Folios & Payments", ico: Receipt, ready: true, perm: "folio.view" },
  { id: "housekeeping", label: "Housekeeping", ico: Sparkles, group: "Operations", ready: true, perm: "housekeeping.view" },
  { id: "maintenance", label: "Maintenance", ico: Wrench, ready: true, perm: "maintenance.view" },
  { id: "audit", label: "Night Audit", ico: MoonStar, ready: true, perm: "night_audit.run" },
  { id: "reports", label: "Reports", ico: ChartColumn, group: "Management", ready: true, perm: "report.view" },
  { id: "settlement", label: "Settlement", ico: Landmark, ready: true, perm: "settlement.view" },
  { id: "import", label: "Jonas Import", ico: Upload, ready: true, perm: "data.import" },
  { id: "settings", label: "Administration", ico: SettingsIcon, ready: true },
  { id: "history", label: "Change History", ico: ScrollText, ready: true, perm: "audit_log.view" },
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

  if (capture) return <PhoneCapture token={capture[1]!} />;
  if (state === "loading") return null;
  if (state === "signup") return <Signup onBack={() => { window.location.hash = "#/"; setState("login"); load(); }} />;
  if (state === "superadmin-setup") return <SuperAdminSetup onDone={load} />;
  if (state === "setup") return <Setup onDone={load} />;
  if (state === "login" || !me) return <Login onDone={load} onSignup={() => { window.location.hash = "#/signup"; setState("signup"); }} onSuperAdminSetup={adminSetup ? () => setState("superadmin-setup") : undefined} />;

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

  return (
    <div className="app">
      <aside className={`sidebar ${menuOpen ? "mobile-open" : ""}`}>
        <div className="brand"><div className="brandmark">1P</div><div><b>OnePMS</b><small>Hotel Operations</small></div></div>
        <nav>
          {NAV.filter((n) => !n.perm || can(n.perm)).map((n) => (
            <div key={n.id} style={{ display: "contents" }}>
              {n.group && <div className="nav-group">{n.group}</div>}
              <a className={`nav-item ${section === n.id ? "active" : ""} ${n.ready ? "" : "soon"}`} href={`#/${n.id}`}>
                <span className="ico"><n.ico size={18} strokeWidth={1.8} /></span>{n.label}{!n.ready && <em className="soon-tag">Soon</em>}
              </a>
            </div>
          ))}
        </nav>
      </aside>
      {menuOpen && <div className="scrim mobile-only" onClick={() => setMenuOpen(false)} />}
      <main className="main">
        <header className="topbar">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <button className="icon-btn menu" style={{ display: "none" }} onClick={() => setMenuOpen(true)} aria-label="Menu"><Menu size={18} /></button>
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
          {item && !item.ready && <ComingSoon label={item.label} />}
          {!item && <ComingSoon label="Page not found" />}
        </div>
      </main>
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
