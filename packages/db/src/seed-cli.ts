import { connectPostgres } from "./index.js";
import { seed } from "./seed.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set (see .env.example)");

const result = await seed(await connectPostgres(url));
console.log(result.skipped ? "WELHAZ already exists, nothing seeded" : `Seeded property ${result.propertyId}`);
process.exit(0);
