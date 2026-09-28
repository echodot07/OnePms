/**
 * Two-factor sign-in with authenticator-app codes (TOTP, RFC 6238:
 * 30-second steps, 6 digits, HMAC-SHA1 — what Google/Microsoft
 * Authenticator and Authy use). Secrets are encrypted at rest with
 * AES-256-GCM; recovery codes are stored only as hashes.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string) {
  const clean = s.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("bad base32");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const STEP_SECONDS = 30;
export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS);

export function totp(secretB32: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", base32Decode(secretB32)).update(counter).digest();
  const off = h[h.length - 1]! & 15;
  const bin = ((h[off]! & 127) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 1_000_000).padStart(6, "0");
}

/**
 * Checks a code against the previous, current and next step (clock drift).
 * Returns the matched step, or null. Steps at or before `lastStep` are
 * refused so a code can't be used twice.
 */
export function verifyTotp(secretB32: string, code: string, lastStep: number | null, now = Date.now()) {
  const c = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const cur = currentStep(now);
  for (const step of [cur - 1, cur, cur + 1]) {
    if (lastStep != null && step <= lastStep) continue;
    const expected = totp(secretB32, step);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(c))) return step;
  }
  return null;
}

export const newTotpSecret = () => base32Encode(randomBytes(20));

export const otpauthUrl = (secret: string, account: string, issuer: string) =>
  `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

/** Recovery codes like "7KQ4-M2XP". */
export function newRecoveryCodes(n = 10) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: n }, () => {
    const b = randomBytes(8);
    const s = [...b].map((x) => alphabet[x % alphabet.length]).join("");
    return `${s.slice(0, 4)}-${s.slice(4)}`;
  });
}
export const normalizeRecovery = (c: string) => c.replace(/[\s-]/g, "").toUpperCase();

// ---------------------------------------------------------------- Sign-in challenges

/**
 * Password OK, code still needed. Kept in memory for 5 minutes, max 5
 * tries. (Fine for one server; a multi-server setup would keep these in the database.)
 */
const challenges = new Map<string, { userId: string; expires: number; attempts: number }>();

export function createChallenge(userId: string) {
  const token = randomBytes(24).toString("base64url");
  challenges.set(token, { userId, expires: Date.now() + 10 * 60_000, attempts: 0 });
  for (const [k, v] of challenges) if (v.expires < Date.now()) challenges.delete(k);
  return token;
}

/** Returns the user id if the challenge is still valid; counts the attempt. */
export function useChallenge(token: string) {
  const c = challenges.get(token);
  if (!c || c.expires < Date.now() || c.attempts >= 5) { challenges.delete(token); return null; }
  c.attempts++;
  return c.userId;
}
export const finishChallenge = (token: string) => challenges.delete(token);

// ---------------------------------------------------------------- Encryption at rest

export class SecretBox {
  constructor(private key: Buffer) {
    if (key.length !== 32) throw new Error("Secret key must be 32 bytes");
  }
  seal(plain: string) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return `v1.${iv.toString("base64")}.${c.getAuthTag().toString("base64")}.${enc.toString("base64")}`;
  }
  open(sealed: string) {
    const [v, iv, tag, data] = sealed.split(".");
    if (v !== "v1" || !iv || !tag || !data) throw new Error("bad sealed value");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
  }
}

/**
 * Production: ONEPMS_SECRET_KEY (32 random bytes, base64) from the host's
 * secret store. Local testing: created once in data/secret.key (git-ignored).
 */
export function loadSecretKey(localFile: string) {
  const env = process.env.ONEPMS_SECRET_KEY;
  if (env) return Buffer.from(env, "base64");
  if (process.env.NODE_ENV === "production") throw new Error("ONEPMS_SECRET_KEY must be set in production");
  if (!existsSync(localFile)) {
    mkdirSync(dirname(localFile), { recursive: true });
    writeFileSync(localFile, randomBytes(32).toString("base64"), { mode: 0o600 });
  }
  return Buffer.from(readFileSync(localFile, "utf8").trim(), "base64");
}
