/**
 * Shift4 constants and safety rules (not certified).
 *
 * From Shift4's Quick Start guide:
 * - Test API https://api.shift4test.com/api/rest/v1, production https://api.shift4api.net/api/rest/v1.
 *   Commerce Engine For Cloud uses these same hosts.
 * - Client GUID: given by Shift4, permanent for the OnePMS interface, the same
 *   for test and production, never a merchant setting.
 * - Headers on every call after the exchange: InterfaceVersion, InterfaceName, CompanyName, AccessToken.
 *
 * Only the two Shift4 hosts above can ever be called (no typed URLs), and
 * MOCK can only reach the in-process fake Shift4.
 */
import { readFileSync } from "node:fs";

export const ENVIRONMENTS = ["mock", "certification", "production"] as const;
export type Shift4Environment = (typeof ENVIRONMENTS)[number];
export const METHODS = ["commerce_engine_cloud", "host_direct", "hybrid", "utg", "commerce_engine_onprem"] as const;
export type Shift4Method = (typeof METHODS)[number];
/** Methods OnePMS can use today. UTG / on-premise Commerce Engine need a hotel-network address, which the host allowlist doesn't allow. */
export const AVAILABLE_METHODS: Shift4Method[] = ["commerce_engine_cloud", "host_direct", "hybrid"];

export const HOSTS = { certification: "api.shift4test.com", production: "api.shift4api.net" } as const;
export const API_URL = { certification: `https://${HOSTS.certification}/api/rest/v1`, production: `https://${HOSTS.production}/api/rest/v1`, mock: "mock://shift4/api/rest/v1" } as const;

export const INTERFACE_NAME = "OnePMS";
export const INTERFACE_VERSION = (() => {
  try { return String(JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version ?? "0.0.0"); } catch { return "0.0.0"; }
})();
/** TODO(SHIFT4-ANALYST): the CompanyName Shift4 registers for the OnePMS interface. */
export const COMPANY_NAME = "OnePMS";

/**
 * The OnePMS Client GUID. Server-side only (environment variable
 * SHIFT4_CLIENT_GUID on the server), never a merchant setting and never sent
 * to the browser. TODO(SHIFT4-ANALYST): Shift4's API Analyst provides it.
 */
export function clientGuid(): string {
  return (process.env.SHIFT4_CLIENT_GUID ?? "").trim();
}
/** Only the fake Shift4 accepts this; it can never reach a real host (see assertAllowedUrl). */
export const MOCK_CLIENT_GUID = "MOCK-ONLY-CLIENT-GUID";

export class Shift4Blocked extends Error {}

/** SSRF / wrong-environment guard: the only URLs a request may go to. */
export function assertAllowedUrl(env: Shift4Environment, url: string) {
  if (env === "mock") {
    if (!url.startsWith("mock://shift4/")) throw new Shift4Blocked("MOCK mode can only talk to the fake Shift4");
    return;
  }
  let host = "";
  try { const u = new URL(url); if (u.protocol !== "https:") throw new Error(); host = u.hostname.toLowerCase(); } catch { throw new Shift4Blocked("Not an allowed Shift4 address"); }
  if (host !== HOSTS[env]) throw new Shift4Blocked(`${env === "certification" ? "Certification" : "Production"} may only call ${HOSTS[env]}`);
}

// ---------------------------------------------------------------- Masking

export const mask = (v: unknown, keep = 4) => {
  const s = String(v ?? "");
  return s.length <= keep ? "••••" : `••••${s.slice(-keep)}`;
};
const luhn = (d: string) => { let sum = 0; for (let i = 0; i < d.length; i++) { let n = Number(d[d.length - 1 - i]); if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; } return sum % 10 === 0; };
const maskPans = (s: string) => s.replace(/\b\d{13,19}\b/g, (m) => (luhn(m) ? `••••${m.slice(-4)}` : m));

const SECRET_KEYS = /^(accesstoken|authtoken|clientguid|password|secret)$/i;
const CARD_SECRET_KEYS = /^(cvv|cvv2|csc|cvc|securitycode|pin|pinblock|track|track1|track2|trackdata|encrypteddata|p2pe|ksn|emv)$/i;

/** Copy of a request/response safe to store and show: no tokens, no card numbers, no CVV/track/PIN. */
export function sanitize(value: unknown, key = ""): unknown {
  if (value == null) return value;
  if (SECRET_KEYS.test(key)) return key.toLowerCase() === "clientguid" ? "[configured]" : mask(value);
  if (CARD_SECRET_KEYS.test(key)) return "[removed]";
  if (/^number$/i.test(key) && typeof value === "string") return `••••${value.replace(/\D/g, "").slice(-4)}`;
  if (/^value$/i.test(key) && typeof value === "string") return mask(value); // card.token.value
  if (Array.isArray(value)) return value.map((v) => sanitize(v));
  if (typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitize(v, k)]));
  if (typeof value === "string") return maskPans(value);
  return value;
}

/** A TLS problem talking to the certification host: tell the admin what to do (never offer to ignore it). */
export function tlsAdvice(code: string | undefined) {
  if (!code || !/CERT|SELF_SIGNED|UNABLE_TO|TLS|SSL/i.test(code)) return null;
  return `The Shift4 server's certificate couldn't be verified (${code}). Shift4's certification certificate may need to be installed on this server: download it from Shift4's portal (Current SSL Certificates), convert it to PEM and point NODE_EXTRA_CA_CERTS at it, then restart OnePMS. Certificate checking is never switched off.`;
}
