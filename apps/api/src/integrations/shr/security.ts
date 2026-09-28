/**
 * Authentication for SHR Generic HTNG, in one place.
 *
 * Supported: WS-Security UsernameToken with PasswordText or PasswordDigest
 * (+ wsu:Timestamp), and HTTP Basic. Optional IP allow-list for inbound.
 *
 * TODO(SHR-DOCS): verify which method SHR uses in UAT and production
 * (UsernameToken text vs digest, Basic, or certificates), and whether a
 * wsu:Timestamp is required.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { BASE64_BINARY, PASSWORD_DIGEST, PASSWORD_TEXT, type ParsedSecurity, type XmlNode } from "./xml.js";

export type AuthMode = "wsse_text" | "wsse_digest" | "basic";
export const AUTH_MODES: AuthMode[] = ["wsse_text", "wsse_digest", "basic"];

/** Allowed clock difference for Created / Timestamp values. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

const digest = (nonceB64: string, created: string, password: string) =>
  createHash("sha1").update(Buffer.concat([Buffer.from(nonceB64, "base64"), Buffer.from(created, "utf8"), Buffer.from(password, "utf8")])).digest("base64");

/**
 * The security part of an outbound message: a wsse:Security header for
 * UsernameToken modes, or an Authorization header for Basic.
 */
export function createShrSecurityHeader(o: { mode: AuthMode; username: string; password: string; now?: Date; ttlSeconds?: number }): { soap?: XmlNode; http: Record<string, string> } {
  const now = o.now ?? new Date();
  const created = now.toISOString();
  if (o.mode === "basic") return { http: { authorization: `Basic ${Buffer.from(`${o.username}:${o.password}`).toString("base64")}` } };
  const expires = new Date(now.getTime() + (o.ttlSeconds ?? 300) * 1000).toISOString();
  const nonce = randomBytes(16).toString("base64");
  const token: XmlNode = { "wsse:Username": o.username };
  if (o.mode === "wsse_digest") {
    token["wsse:Password"] = { "@_Type": PASSWORD_DIGEST, "#text": digest(nonce, created, o.password) };
    token["wsse:Nonce"] = { "@_EncodingType": BASE64_BINARY, "#text": nonce };
    token["wsu:Created"] = created;
  } else {
    token["wsse:Password"] = { "@_Type": PASSWORD_TEXT, "#text": o.password };
  }
  return {
    soap: {
      "@_soap:mustUnderstand": "1",
      "wsu:Timestamp": { "wsu:Created": created, "wsu:Expires": expires },
      "wsse:UsernameToken": token,
    },
    http: {},
  };
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a, "utf8"), y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Nonces seen recently (digest mode): the same nonce twice is a replay. */
const seenNonces = new Map<string, number>();
function nonceReplayed(nonce: string, now: number) {
  for (const [k, exp] of seenNonces) if (exp < now) seenNonces.delete(k);
  if (seenNonces.has(nonce)) return true;
  seenNonces.set(nonce, now + 2 * MAX_CLOCK_SKEW_MS);
  return false;
}

export type AuthCheck = { ok: true } | { ok: false; reason: string };

/** Checks an inbound message's credentials, timestamp and nonce. Never logs the password. */
export function verifyShrSecurity(
  sec: ParsedSecurity | null,
  httpAuthorization: string | undefined,
  expected: { mode: AuthMode; username: string | null; password: string | null },
  now = new Date(),
): AuthCheck {
  if (!expected.username || !expected.password) return { ok: false, reason: "Inbound credentials are not set up in OnePMS" };
  const t = now.getTime();
  const fresh = (iso: string | null) => {
    if (!iso) return true;
    const v = Date.parse(iso);
    return Number.isFinite(v) && Math.abs(t - v) <= MAX_CLOCK_SKEW_MS;
  };
  if (sec && (!fresh(sec.timestampCreated) || !fresh(sec.created))) return { ok: false, reason: "Message timestamp is outside the allowed 5 minutes (possible replay)" };
  if (sec?.timestampExpires && Date.parse(sec.timestampExpires) < t - MAX_CLOCK_SKEW_MS) return { ok: false, reason: "Message has expired" };

  if (expected.mode === "basic") {
    const m = /^Basic\s+(.+)$/i.exec(httpAuthorization ?? "");
    if (!m) return { ok: false, reason: "Missing HTTP Basic credentials" };
    const [u, ...rest] = Buffer.from(m[1]!, "base64").toString("utf8").split(":");
    return u !== undefined && same(u, expected.username) && same(rest.join(":"), expected.password) ? { ok: true } : { ok: false, reason: "Wrong username or password" };
  }
  if (!sec?.username || sec.password == null) return { ok: false, reason: "Missing WS-Security UsernameToken" };
  if (!same(sec.username, expected.username)) return { ok: false, reason: "Wrong username or password" };
  if (expected.mode === "wsse_digest" || sec.passwordType === PASSWORD_DIGEST) {
    if (!sec.nonce || !sec.created) return { ok: false, reason: "Password digest needs a Nonce and Created" };
    if (!same(sec.password, digest(sec.nonce, sec.created, expected.password))) return { ok: false, reason: "Wrong username or password" };
    if (nonceReplayed(sec.nonce, t)) return { ok: false, reason: "Nonce was already used (replay)" };
    return { ok: true };
  }
  return same(sec.password, expected.password) ? { ok: true } : { ok: false, reason: "Wrong username or password" };
}

/** Inbound IP allow-list (empty = any address). */
export const ipAllowed = (ip: string, allowed: string[]) => !allowed.length || allowed.includes(ip) || allowed.includes(ip.replace(/^::ffff:/, ""));
