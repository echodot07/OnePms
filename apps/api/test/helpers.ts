process.env.LOG_LEVEL ??= "warn";
import { connectPglite, seed, type Db } from "@onepms/db";
import { buildApp } from "../src/app.js";
import type { MailSender } from "../src/integrations/email.js";

export const OWNER_PW = "correct horse battery";

/** Fresh in-memory hotel with an owner signed in. */
export async function testHotel(businessDate?: string, opts: { mail?: MailSender } = {}) {
  const db = (await connectPglite()) as unknown as Db;
  await seed(db);
  const app = await buildApp({ db, setupCode: "SETUP123", ...(opts.mail ? { mail: opts.mail } : {}) });
  const pg = (db as any).$client;
  if (businessDate) {
    const [p] = (await pg.query(`select id from properties where code='WELHAZ'`)).rows;
    await pg.query(`insert into business_dates(property_id, "current_date") values($1,$2)`, [p.id, businessDate]);
  }

  async function call(method: string, url: string, body?: unknown, cookie?: string) {
    const headers: Record<string, string> = {};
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
