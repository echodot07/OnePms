import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { connectPglite, connectPostgres, seed, users, type Db } from "@onepms/db";
import { buildApp } from "./app.js";
import { loadSecretKey } from "./mfa.js";
import { startScheduler } from "./scheduler.js";
import type { Ctx } from "./app.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const url = process.env.DATABASE_URL;

// No DATABASE_URL = local test database stored in <repo>/data/dev-db (git-ignored).
const db: Db = url ? await connectPostgres(url) : ((await connectPglite(repoRoot + "data/dev-db")) as unknown as Db);
await seed(db);

const userCount = Number((await db.select({ n: sql<number>`count(*)` }).from(users))[0]?.n ?? 0);
const setupCode = userCount === 0 ? randomBytes(4).toString("hex").toUpperCase() : null;

const app = await buildApp({
  db,
  setupCode,
  secretKey: loadSecretKey(repoRoot + "data/secret.key"),
  dataDir: repoRoot + "data",
  webDist: repoRoot + "apps/web/dist",
  secureCookies: process.env.NODE_ENV === "production",
});

const port = Number(process.env.PORT ?? 3001);
await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
startScheduler({ db, dataDir: null } as unknown as Ctx, app.log);

console.log(`\nOnePMS API on http://localhost:${port}  (database: ${url ? "PostgreSQL" : "local test database in data/dev-db"})`);
if (setupCode) console.log(`\n  FIRST-TIME SETUP CODE: ${setupCode}\n  Enter it on the setup screen to create the Owner account.\n`);
