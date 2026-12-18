import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { createPool, createSchema } from "./db.js";

for (const name of ["NWC_URI", "DATABASE_URL", "SESSION_SECRET"]) {
  if (!process.env[name]) throw new Error(`Set ${name} (see env.example).`);
}

const pool = createPool(process.env.DATABASE_URL);
await createSchema(pool);
const app = createApp({
  pool,
  nwc: process.env.NWC_URI,
  sessionSecret: process.env.SESSION_SECRET,
});
const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port }, () => console.log(`Shop on http://localhost:${port}`));
