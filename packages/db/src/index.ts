import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import postgres from "postgres";
import * as schema from "./schema/index.js";

export * from "./schema/index.js";
export { seed, ensureDefaults, provisionHotel, LOOKUP_LISTS } from "./seed.js";
export { DEFAULT_TEMPLATES, TEMPLATE_KINDS, type DocBlock, type DocContent } from "./templates.js";

export const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

/** Production / staging: a real PostgreSQL server. */
export async function connectPostgres(url: string) {
  const db = drizzlePostgres(postgres(url), { schema });
  await migratePostgres(db, { migrationsFolder });
  return db;
}

/**
 * Local testing without installing Postgres: PGlite (real Postgres compiled
 * to WebAssembly). Pass a folder to keep data between restarts, or nothing
 * for an in-memory database.
 */
export async function connectPglite(dataDir?: string) {
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const client = new PGlite({ ...(dataDir ? { dataDir } : {}), extensions: { btree_gist } });
  const db = drizzlePglite(client, { schema });
  await migratePglite(db, { migrationsFolder });
  return db;
}

/** Works with either driver, and with a transaction (tx) too. */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
