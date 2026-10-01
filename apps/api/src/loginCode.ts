/**
 * Mandatory email sign-in code (two-factor). After the password is right,
 * a 6-digit code is emailed by OnePMS itself: Resend (RESEND_API_KEY, from a
 * verified subdomain such as mail.onedashboard.info), or an SMTP server
 * (ONEPMS_SMTP_*). Valid 10 minutes, 5 tries, resend at most 3 times (30 s apart).
 * Only a hash of the code is kept, in memory, tied to the sign-in challenge.
 */
import { randomInt, timingSafeEqual } from "node:crypto";
import { sha256 } from "./auth.js";
import type { MailMessage, MailSender, SmtpConfig } from "./integrations/email.js";
import { renderEmail } from "./emailTheme.js";

export const CODE_MINUTES = 10;
const codes = new Map<string, { hash: string; sentAt: number; sends: number; expires: number }>();

/** OnePMS's own outgoing mail (not a hotel's SMTP settings). */
export function platformSmtp(): SmtpConfig | null {
  const host = (process.env.ONEPMS_SMTP_HOST ?? "").trim();
  const from = (process.env.ONEPMS_MAIL_FROM ?? "").trim();
  if (!host || !from) return null;
  const port = Number(process.env.ONEPMS_SMTP_PORT ?? 587);
  return {
    host, port, secure: (process.env.ONEPMS_SMTP_SECURE ?? (port === 465 ? "true" : "false")) === "true",
    user: process.env.ONEPMS_SMTP_USER?.trim() || null, password: process.env.ONEPMS_SMTP_PASSWORD || null, from, fromName: process.env.ONEPMS_MAIL_FROM_NAME?.trim() || "OnePMS",
  };
}

/** Sends one OnePMS email (sign-in codes). */
export type PlatformMailer = { label: string; send: (msg: MailMessage, idempotencyKey?: string) => Promise<void> };
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/** Resend (https://resend.com/docs/api-reference/emails/send-email): POST /emails with a Bearer API key. */
export function resendMailer(apiKey: string, from: string, doFetch: Fetch = fetch as unknown as Fetch): PlatformMailer {
  return {
    label: "Resend",
    async send(msg, idempotencyKey) {
      const res = await doFetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
        body: JSON.stringify({ from, to: msg.to, subject: msg.subject, html: msg.html, text: msg.text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        let why = "";
        try { const j = JSON.parse(await res.text()); why = String(j?.message ?? j?.name ?? ""); } catch { /* not JSON */ }
        // The API key never appears in errors or logs.
        throw new Error(`Resend refused the email (HTTP ${res.status}${why ? `: ${why.replace(apiKey, "[key]")}` : ""})`);
      }
    },
  };
}

/** OnePMS's own sender from the environment: Resend first, then SMTP; null = not set up. */
export function platformMailerFromEnv(mail: MailSender, doFetch?: Fetch): PlatformMailer | null {
  const key = (process.env.RESEND_API_KEY ?? "").trim();
  const from = (process.env.ONEPMS_MAIL_FROM ?? "").trim();
  const name = (process.env.ONEPMS_MAIL_FROM_NAME ?? "OnePMS").trim();
  if (key && from) return resendMailer(key, name && !from.includes("<") ? `${name} <${from}>` : from, doFetch);
  const smtp = platformSmtp();
  if (smtp) return { label: "SMTP", send: async (msg) => { await mail.send(smtp, msg); } };
  return null;
}

export const maskEmail = (e: string) => e.replace(/^(.)(.*)(@.*)$/, (_, a: string, b: string, c: string) => `${a}${"•".repeat(Math.min(6, Math.max(2, b.length)))}${c}`);

export type CodeMail = { mailer: PlatformMailer | null; devPrint: boolean; log: (msg: string) => void };

/** Creates (or replaces) the code for a challenge and emails it. */
/** purpose "signup": the code confirms a new hotel account's email before it is created. */
export async function sendLoginCode(challenge: string, to: string, name: string, m: CodeMail, purpose: "signin" | "signup" = "signin") {
  const signup = purpose === "signup";
  const prev = codes.get(challenge);
  if (prev && Date.now() - prev.sentAt < 30_000) throw Object.assign(new Error("Wait 30 seconds before asking for another code."), { status: 429 });
  if (prev && prev.sends >= 4) throw Object.assign(new Error("Too many codes sent. Start again."), { status: 429 });
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  codes.set(challenge, { hash: sha256(code), sentAt: Date.now(), sends: (prev?.sends ?? 0) + 1, expires: Date.now() + CODE_MINUTES * 60_000 });
  for (const [k, v] of codes) if (v.expires < Date.now()) codes.delete(k);
  if (!m.mailer) {
    if (!m.devPrint) throw Object.assign(new Error("Sign-in email isn't set up on this server yet (RESEND_API_KEY). Contact OnePMS support."), { status: 503 });
    m.log(`\n  [dev] OnePMS ${signup ? "sign-up email" : "sign-in"} code for ${to}: ${code}  (no RESEND_API_KEY set, so it's printed here instead of emailed)\n`);
    return;
  }
  const body = renderEmail({
    preheader: `Your code is ${code}. It expires in ${CODE_MINUTES} minutes.`,
    badge: { text: signup ? "Confirm your email" : "Sign-in code", tone: "blue" },
    title: signup ? "Confirm your email for OnePMS" : "Your one-time sign-in code",
    html: [signup ? `Hi ${escape(name)}, enter this code on the OnePMS sign-up screen to confirm this is your email and create your hotel account.` : `Hi ${escape(name)}, enter this code on the OnePMS sign-in screen to finish signing in.`],
    hero: { label: "Your code", value: code, sub: `Expires in ${CODE_MINUTES} minutes · works once`, code: true },
    note: signup ? "<b>Didn't sign up for OnePMS?</b> Ignore this email; no account is created without this code." : "<b>Didn't try to sign in?</b> Someone may know your password. Change it in OnePMS → My password and tell your manager. OnePMS will never ask you for this code by phone or email.",
    footer: "OnePMS · Sign-in security",
  });
  await m.mailer.send({
    to: [to], subject: signup ? `${code} confirms your email for OnePMS` : `${code} is your OnePMS sign-in code`, ...body,
  }, `login-${sha256(challenge).slice(0, 32)}-${(prev?.sends ?? 0) + 1}`);
}

/** True when the code matches this challenge's latest emailed code (one use). */
export function checkLoginCode(challenge: string, code: string) {
  const c = codes.get(challenge);
  if (!c || c.expires < Date.now() || !/^\d{6}$/.test(code)) return false;
  const ok = timingSafeEqual(Buffer.from(sha256(code)), Buffer.from(c.hash));
  if (ok) codes.delete(challenge);
  return ok;
}
export const hasLoginCode = (challenge: string) => codes.has(challenge);
export const dropLoginCode = (challenge: string) => codes.delete(challenge);

const escape = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
