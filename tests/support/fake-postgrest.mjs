// Minimal stand-in for Supabase's PostgREST: POST /rest/v1/rpc/<fn> -> call().
import http from "node:http";
import { call } from "./db.mjs";

const STATUS = { "28000": 403, "42501": 401, "42883": 404, PGRST202: 404 };

export function startFakePostgrest(pool, { key = "sb_publishable_test" } = {}) {
  const server = http.createServer(async (req, res) => {
    const send = (s, b) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(b)); };
    if (req.headers.apikey !== key) return send(401, { message: "Invalid API key" });
    const m = req.url.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/);
    if (!m || req.method !== "POST") return send(404, { code: "PGRST202", message: "not found" });
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try {
      const r = await call(pool, m[1], raw ? JSON.parse(raw) : {});
      send(200, r ?? null);
    } catch (e) {
      send(STATUS[e.code] || 400, { code: e.code, message: e.message });
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, key, close: () => new Promise((r) => server.close(r)),
  })));
}
