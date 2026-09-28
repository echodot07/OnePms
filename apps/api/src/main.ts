import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { connectPglite, connectPostgres, ensureDefaults, properties, seed, users, type Db } from "@onepms/db";
import { eq } from "drizzle-orm";
import { ensureChannelRatePlans } from "./domain/channels.js";
import { appContext, buildApp } from "./app.js";
import { loadSecretKey } from "./mfa.js";
import { startScheduler } from "./scheduler.js";
import { lanAddresses, lanCertificate } from "./tls.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
// Settings for this computer (git-ignored): <repo>/.env, e.g. RESEND_API_KEY. A server uses /etc/onepms.env instead.
if (existsSync(repoRoot + ".env")) process.loadEnvFile(repoRoot + ".env");
const url = process.env.DATABASE_URL;
// "npm run start:lan": this PC keeps http://localhost:3001; phones on the hotel
// Wi-Fi get https://<wifi-address>:3001 (same port, so one firewall rule).
const lanMode = process.argv.includes("--lan");
process.env.ONEPMS_DATA_DIR ??= repoRoot + "data";
/** Uploaded files (ID images, imports), the local secret key and the dev database. On a server: e.g. /var/lib/onepms. */
const dataDir = process.env.ONEPMS_DATA_DIR.replace(/[\/]$/, "");

// No DATABASE_URL = local test database stored in <repo>/data/dev-db (git-ignored).
const db: Db = url ? await connectPostgres(url) : ((await connectPglite(dataDir + "/dev-db")) as unknown as Db);
const production = process.env.NODE_ENV === "production";
// The demo hotel (Welcome Suites) is only for this development computer. A real
// server starts empty: hotels sign up with access codes from the Super Admin.
if (!url || process.env.ONEPMS_DEMO_HOTEL === "1") await seed(db);
else for (const p of await db.select({ id: properties.id }).from(properties)) await ensureDefaults(db, p.id);
// Expedia / Booking.com nightly, weekly and monthly rates that follow the hotel's own rates.
for (const p of await db.select({ id: properties.id }).from(properties)) await ensureChannelRatePlans(db, p.id);

const userCount = Number((await db.select({ n: sql<number>`count(*)` }).from(users))[0]?.n ?? 0);
const superAdmins = Number((await db.select({ n: sql<number>`count(*)` }).from(users).where(eq(users.isSuperAdmin, true)))[0]?.n ?? 0);
// Needed until the Super Admin exists (and, on the development computer, the demo hotel's owner).
const setupCode = userCount === 0 || superAdmins === 0 ? randomBytes(4).toString("hex").toUpperCase() : null;

const app = await buildApp({
  db,
  setupCode,
  secretKey: loadSecretKey(dataDir + "/secret.key"),
  dataDir,
  webDist: repoRoot + "apps/web/dist",
  secureCookies: production,
  // Sign-in codes: emailed through ONEPMS_SMTP_*; on a development computer without it they're printed here.
  devPrintCodes: !production,
});

const port = Number(process.env.PORT ?? 3001);
await app.listen({ port, host: lanMode ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1") });
// Background jobs (night audit email, SHR queue, …) get the app's real context: mail sender, card processor, secrets.
startScheduler(appContext(app), app.log);

console.log(`\nOnePMS API on http://localhost:${port}  (database: ${url ? "PostgreSQL" : "local test database in data/dev-db"})`);
if (lanMode) {
  // Phones use HTTPS (their browsers only allow the camera on HTTPS pages).
  const ips = lanAddresses();
  const httpsPort = Number(process.env.HTTPS_PORT ?? port);
  const phoneApp = await buildApp({
    db, setupCode, secretKey: loadSecretKey(dataDir + "/secret.key"), dataDir, webDist: repoRoot + "apps/web/dist",
    secureCookies: true, https: await lanCertificate(dataDir, ips), devPrintCodes: !production,
  });
  if (ips[0]) await phoneApp.listen({ port: httpsPort, host: ips[0] });
  process.env.PUBLIC_URL ??= `https://${ips[0] ?? "localhost"}:${httpsPort}`;
  console.log(`  Phones on the hotel Wi-Fi: ${process.env.PUBLIC_URL}  (first time: tap Advanced → Proceed)`);
  if (!ips.length) console.log("  ⚠ No Wi-Fi/Ethernet address found. Is this PC connected to the network?");
}
if (setupCode) console.log(`\n  FIRST-TIME SETUP CODE: ${setupCode}\n  Enter it on the setup screen to create the ${superAdmins === 0 ? "Super Admin" : "Owner"} account.\n`);
if (!process.env.RESEND_API_KEY && !process.env.ONEPMS_SMTP_HOST) console.log(production ? "  ⚠ RESEND_API_KEY isn't set: nobody can sign in until sign-in code emails are configured." : "  Sign-in codes are printed here (no RESEND_API_KEY in .env).");
