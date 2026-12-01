// Local full stack: Postgres + fake PostgREST + the real Worker. `npm run dev`
import { startDb } from "./db.mjs";
import { startFakePostgrest } from "./fake-postgrest.mjs";
import { serveWorker } from "./node-worker.mjs";

const db = startDb(54331);
const api = await startFakePostgrest(db.pool);
const app = await serveWorker({ SUPABASE_URL: api.url, SUPABASE_KEY: api.key }, Number(process.env.PORT || 8787));
console.log(`App running at ${app.url}  (admin PIN: test-pin-123)`);
process.on("SIGINT", async () => { await app.close(); await api.close(); await db.stop(); process.exit(0); });
