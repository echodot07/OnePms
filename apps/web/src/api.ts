export class ApiError extends Error {
  /** `data`: everything the server sent with the error (e.g. do-not-rent matches). */
  constructor(public status: number, message: string, public data: any = null) {
    super(message);
  }
}

/** The front-desk station this computer is set to (per browser, not per user). */
const STATION_KEY = "onepms.station";
export function currentStation(): string | null {
  try { return localStorage.getItem(STATION_KEY); } catch { return null; }
}
export function setCurrentStation(id: string | null) {
  try { if (id) localStorage.setItem(STATION_KEY, id); else localStorage.removeItem(STATION_KEY); } catch { /* private mode */ }
  window.dispatchEvent(new Event("onepms-station"));
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = body !== undefined ? { "content-type": "application/json" } : {};
  const station = currentStation();
  if (station) headers["x-onepms-station"] = station;
  const res = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers,
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data);
  return data as T;
}

export interface Me {
  user: { id: string; email: string; displayName: string };
  role: string;
  permissions: string[];
  property: { id: string; code: string; name: string; timezone: string; mfaRequired: boolean };
  businessDate: string;
  mfaEnabled: boolean;
  mfaSetupRequired: boolean;
  recoveryCodesLeft: number;
  /** Set after a Super Admin password reset. */
  mustChangePassword?: boolean;
  /** OnePMS platform operator (no hotel: role, property etc. are missing). */
  superAdmin?: boolean;
  /** The person's own screen choices. */
  prefs?: { navHidden?: string[]; navCollapsed?: boolean };
}

export const dollars = (cents: number | null | undefined) =>
  cents == null ? "" : (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

export const longDate = (iso: string) =>
  new Date(iso + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });


/**
 * Downloads a CSV laid out like the hotel's Jonas exports: every row repeats
 * the hotel name, "Business Date:" + the long date, "Printed Date:" + when,
 * and the report title, followed by the column captions and the values.
 */
export function downloadJonasCsv(file: string, o: { hotel: string; timezone: string; businessDate: string; title: string; subtitle?: string; columns: string[]; rows: unknown[][] }) {
  const esc = (v: unknown) => { const t = String(v ?? ""); const x = /^[=+\-@\t\r]/.test(t) && !/^-?\d/.test(t) ? `'${t}` : t; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
  const long = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : d);
  const printed = new Intl.DateTimeFormat("en-US", { timeZone: o.timezone, weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }).format(new Date()).replace(" at ", " ");
  const head = ["HotelName", "BusinessDateCaption", "BusinessDateVal", "PrintedCaption", "PrintedValue", "ReportTitle", "ReportPeriod", ...o.columns.map((c) => `${c} Caption`), ...o.columns];
  const base = [o.hotel, "Business Date:", long(o.businessDate), "Printed Date:", printed, o.title, o.subtitle ?? ""];
  const lines = [head, ...o.rows.map((r) => [...base, ...o.columns, ...r])].map((r) => r.map(esc).join(","));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv" }));
  a.download = file; a.click(); URL.revokeObjectURL(a.href);
}

/** "$1,253.22" / "($20.00)", like the Jonas exports. */
export const jonasMoney = (cents: number | null | undefined) => {
  if (cents == null) return "";
  const t = `$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return cents < 0 ? `(${t})` : t;
};
