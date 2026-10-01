/**
 * Bot protection with Cloudflare Turnstile (free, usually invisible to people).
 *
 * On when the server has TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY (from
 * Cloudflare → Turnstile → Add widget for the OnePMS domain). Then sign-in,
 * hotel sign-up, forgot password and the website forms need a passed check.
 * Off (keys missing): those forms rely on rate limits and lockouts alone.
 *
 * Docs: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 */
import { HttpError } from "./auth.js";

export const TURNSTILE_HOST = "https://challenges.cloudflare.com";

export type CaptchaVerify = (token: string, ip: string) => Promise<boolean>;

export function captchaSiteKey(): string | null {
  const site = (process.env.TURNSTILE_SITE_KEY ?? "").trim();
  const secret = (process.env.TURNSTILE_SECRET_KEY ?? "").trim();
  return site && secret ? site : null;
}

/** Asks Cloudflare whether the token is genuine (one use, 5 minutes). Fails closed if Cloudflare can't be reached. */
export const turnstileVerify: CaptchaVerify = async (token, ip) => {
  const secret = (process.env.TURNSTILE_SECRET_KEY ?? "").trim();
  try {
    const res = await fetch(`${TURNSTILE_HOST}/turnstile/v0/siteverify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token, remoteip: ip }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    const j = (await res.json().catch(() => null)) as { success?: boolean } | null;
    return !!j?.success;
  } catch {
    return false;
  }
};

/**
 * Throws 400 unless the bot check passed. `enabled` is decided once at start-up
 * (keys present), or forced by tests.
 */
export async function requireCaptcha(c: { enabled: boolean; verify: CaptchaVerify }, token: unknown, ip: string) {
  if (!c.enabled) return;
  if (typeof token !== "string" || token.length < 10 || token.length > 4096 || !(await c.verify(token, ip))) {
    throw new HttpError(400, "Please complete the security check and try again.", { captcha: true });
  }
}
