process.env.LOG_LEVEL ??= "warn";
import { connectPglite, seed, type Db } from "@onepms/db";
import { buildApp } from "../src/app.js";
import { setLeakCheck } from "../src/auth.js";

// Tests never call the real leaked-password service: only this one password counts as leaked.
export const LEAKED_PW = "password1234567";
setLeakCheck(async (pw) => pw === LEAKED_PW);
import type { MailSender } from "../src/integrations/email.js";
import type { PlatformMailer } from "../src/loginCode.js";
import type { Transport } from "../src/integrations/shift4/client.js";
import type { MarketFetch } from "../src/domain/market.js";
import type { CaptchaVerify } from "../src/captcha.js";

export const OWNER_PW = "correct horse battery";

/** Fresh in-memory hotel with an owner signed in. */
export async function testHotel(businessDate?: string, opts: { mail?: MailSender; checkInPaymentRule?: boolean; shift4Transport?: Transport; shift4SandboxTransport?: Transport; emailLoginCode?: boolean; platformMailer?: PlatformMailer; marketFetch?: MarketFetch; captcha?: { enabled: boolean; verify: CaptchaVerify } } = {}) {
  const db = (await connectPglite()) as unknown as Db;
  await seed(db);
  const app = await buildApp({ db, setupCode: "SETUP123", emailLoginCode: !!opts.emailLoginCode, captcha: opts.captcha ?? { enabled: false, verify: async () => false }, platformMailer: opts.platformMailer ?? null, ...(opts.mail ? { mail: opts.mail } : {}), ...(opts.marketFetch ? { marketFetch: opts.marketFetch } : {}), ...(opts.shift4Transport ? { shift4Transport: opts.shift4Transport } : {}), ...(opts.shift4SandboxTransport ? { shift4SandboxTransport: opts.shift4SandboxTransport } : {}) });
  const pg = (db as any).$client;
  // Most tests check guests in without paying first; the payment rule has its own tests.
  if (!opts.checkInPaymentRule) {
    await pg.query(`update properties set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('admin', coalesce(settings->'admin', '{}'::jsonb) || '{"checkIn":{"minPaymentPercent":0}}'::jsonb)`);
  }
  if (businessDate) {
    const [p] = (await pg.query(`select id from properties where code='WELHAZ'`)).rows;
    await pg.query(`insert into business_dates(property_id, "current_date") values($1,$2)`, [p.id, businessDate]);
  }

  async function call(method: string, url: string, body?: unknown, cookie?: string, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { ...extra };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await app.inject({ method: method as any, url, headers, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
    const set = r.cookies.find((c) => c.name === "onepms_session");
    const parse = (t: string) => { try { return JSON.parse(t); } catch { return t; } };
    return { status: r.statusCode, body: r.body ? parse(r.body) : null, cookie: set ? `onepms_session=${set.value}` : undefined };
  }

  const owner = (await call("POST", "/api/setup", { code: "SETUP123", email: "owner@example.com", displayName: "Owner", password: OWNER_PW })).cookie!;
  return { db, pg, app, call, owner };
}
