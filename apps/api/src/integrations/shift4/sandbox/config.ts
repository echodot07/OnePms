/**
 * Shift4 Developer Sandbox: rules and constants (test mode only).
 *
 * From Shift4's developer docs (https://dev.shift4.com/docs/api):
 * - Base URL https://api.shift4.com, HTTP Basic auth with the secret key as
 *   the username and a blank password, JSON bodies (official shift4-node SDK).
 * - Amounts in minor units; charges, captures, refunds, tokens, customers, events.
 * - Idempotency-Key header; replays answer with Idempotent-Replayed: true.
 * - Webhooks are not signed: trust only the event id and fetch the event
 *   from the API (GET /events/{id}); never process the same event twice.
 *
 * This is NOT the Shift4 PMS certification interface (Client GUID, Auth
 * Token, api.shift4test.com): keys, hosts and code are kept apart.
 */
import { createHash, randomBytes } from "node:crypto";
import { mask, sanitize as sanitizePms } from "../config.js";

export const SANDBOX_HOST = "api.shift4.com";
export const SANDBOX_URL = `https://${SANDBOX_HOST}`;
/** The offline fake sandbox (automated tests, Test Center "fake"). No network code. */
export const FAKE_SANDBOX_URL = "mock://shift4-sandbox";
export const TEST_CARDS_DOC = "https://dev.shift4.com/docs/testing";
export const API_DOC = "https://dev.shift4.com/docs/api";

export class SandboxBlocked extends Error {}

/** SSRF guard: the sandbox may only call api.shift4.com (or the in-process fake). Never the PMS hosts. */
export function assertSandboxUrl(url: string, fake: boolean) {
  if (fake) {
    if (!url.startsWith(`${FAKE_SANDBOX_URL}/`)) throw new SandboxBlocked("The fake sandbox only answers mock:// requests");
    return;
  }
  let host = "";
  try { const u = new URL(url); if (u.protocol !== "https:" || u.port) throw new Error(); host = u.hostname.toLowerCase(); } catch { throw new SandboxBlocked("Not an allowed Shift4 sandbox address"); }
  if (host !== SANDBOX_HOST) throw new SandboxBlocked(`The Developer Sandbox may only call ${SANDBOX_HOST}`);
}

// ---------------------------------------------------------------- Keys

/**
 * Test keys only. Live keys are refused outright, so the sandbox can never move real money.
 * TODO(SHIFT4-DOCS): the docs show sk_test_ / pk_test_ in examples; confirm there are no other test-key prefixes.
 */
export const SECRET_KEY_RE = /^sk_test_[A-Za-z0-9]{8,200}$/;
export const PUBLIC_KEY_RE = /^pk_test_[A-Za-z0-9]{8,200}$/;
export const isLiveKey = (k: string) => /_live_/i.test(k);

/** SHIFT4_DEV_MODE must be "test" (or unset). Anything else keeps the sandbox off. */
export function sandboxModeOk() {
  const m = (process.env.SHIFT4_DEV_MODE ?? process.env.SHIFT4_SANDBOX_MODE ?? "test").trim().toLowerCase();
  return m === "test";
}

/** Webhook URL token (OnePMS's own, because Shift4 doesn't sign webhooks). Only the hash is stored. */
export const newWebhookToken = () => randomBytes(24).toString("base64url");
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

// ---------------------------------------------------------------- Test cards

/**
 * Shift4's published test card numbers (https://dev.shift4.com/docs/testing).
 * The API only ever accepts one of these keys; a card number can't be typed,
 * so a real card can't be sent in test mode.
 */
export const TEST_CARDS = {
  visa_success: { number: "4242424242424242", label: "Visa, succeeds", expect: "successful" },
  visa_success_2: { number: "4012000100000007", label: "Visa (2), succeeds", expect: "successful" },
  card_declined: { number: "4916018475814056", label: "Declined: card_declined", expect: "card_declined" },
  insufficient_funds: { number: "4024007118468684", label: "Declined: insufficient_funds", expect: "insufficient_funds" },
  incorrect_cvc: { number: "4024007134364842", label: "Declined: incorrect_cvc", expect: "incorrect_cvc" },
} as const;
export type TestCardKey = keyof typeof TEST_CARDS;
export const TEST_CARD_KEYS = Object.keys(TEST_CARDS) as TestCardKey[];
/** Expiry/CVC for the test cards (any future date; TODO(SHIFT4-DOCS): confirm the sandbox accepts any CVC). Never stored. */
export const testCardExtras = () => ({ expMonth: "12", expYear: String(new Date().getFullYear() + 3), cvc: "123" });

// ---------------------------------------------------------------- Masking

const TOKEN_KEYS = /^(card|token|tokenid|cardid|customerid|fingerprint|secretkey|publickey|authorization|webhooktoken)$/i;

/** Safe copy of a sandbox request/response: PMS rules (card number, CVC, secrets) plus sandbox token/card ids masked. */
export function sanitize(value: unknown, key = ""): unknown {
  if (value == null) return value;
  if (TOKEN_KEYS.test(key) && typeof value === "string") return mask(value);
  if (/^(expmonth|expyear)$/i.test(key)) return "[removed]";
  if (Array.isArray(value)) return value.map((v) => sanitize(v));
  if (typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitize(v, k)]));
  return sanitizePms(value, key);
}
