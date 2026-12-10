// Worker unit tests: routing, allowlist, request validation, error hiding,
// rate limiting and security headers. Supabase is replaced by a mock fetch.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { RPC, SECURITY_HEADERS } from "../worker/src/index.js";
import { ASSETS } from "../worker/src/assets.js";

const ORIGIN = "https://vote.example.com";
const env = { SUPABASE_URL: "https://proj.supabase.co/", SUPABASE_KEY: "sb_publishable_abc" };
let calls, upstream, realFetch;

beforeEach(() => {
  calls = [];
  upstream = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return upstream(url, init); };
});
afterEach(() => { globalThis.fetch = realFetch; });

const rpc = (fn, body = {}, headers = {}, method = "POST", e = env) =>
  worker.fetch(new Request(`${ORIGIN}/api/rpc/${fn}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "1.2.3.4", ...headers },
    body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), e);

function assertSecurityHeaders(res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(k), v, k);
}

describe("static assets", () => {
  test("serves index.html at / with security headers and no-cache", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/`), env);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type"), /text\/html/);
    assert.equal(res.headers.get("Cache-Control"), "no-cache");
    assertSecurityHeaders(res);
    assert.match(await res.text(), /<div id="app">/);
  });

  test("CSP forbids inline script, framing and third-party connections", () => {
    const csp = SECURITY_HEADERS["Content-Security-Policy"];
    assert.match(csp, /script-src 'self' https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/xlsx\/0\.18\.5\/xlsx\.full\.min\.js(;|$)/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /connect-src 'self'(;|$)/);
    assert.match(csp, /default-src 'none'/);
  });

  test("the shipped HTML/JS contain no inline scripts or inline event handlers", () => {
    const html = ASSETS["/index.html"].body;
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i);
    for (const k of ["/index.html", "/app.js"]) assert.doesNotMatch(ASSETS[k].body, /\son(click|keydown|change|submit|load|error)=/i, k);
  });

  test("serves binary logo, supports ETag revalidation and HEAD", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/logo.jpg`), env);
    assert.equal(res.headers.get("Content-Type"), "image/jpeg");
    const buf = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...buf.slice(0, 3)], [0xff, 0xd8, 0xff]);
    const etag = res.headers.get("ETag");
    const again = await worker.fetch(new Request(`${ORIGIN}/logo.jpg`, { headers: { "If-None-Match": etag } }), env);
    assert.equal(again.status, 304);
    const head = await worker.fetch(new Request(`${ORIGIN}/app.js`, { method: "HEAD" }), env);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  });

  test("unknown paths 404, path traversal does not escape, POST to assets is refused", async () => {
    for (const p of ["/nope", "/../wrangler.jsonc", "/%2e%2e/package.json", "/worker/src/index.js"]) {
      const res = await worker.fetch(new Request(`${ORIGIN}${p}`), env);
      assert.equal(res.status, 404, p);
      assertSecurityHeaders(res);
    }
    const res = await worker.fetch(new Request(`${ORIGIN}/`, { method: "POST", body: "x" }), env);
    assert.equal(res.status, 405);
  });

  test("health endpoint", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/api/health`), env);
    assert.deepEqual(await res.json(), { ok: true });
  });
});

describe("RPC proxy", () => {
  test("forwards allowlisted calls to Supabase with the key and returns JSON uncached", async () => {
    upstream = () => new Response('{"voting_open":true}', { status: 200 });
    const res = await rpc("vs_public_state");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { voting_open: true });
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assertSecurityHeaders(res);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://proj.supabase.co/rest/v1/rpc/vs_public_state");
    assert.equal(calls[0].init.headers.apikey, "sb_publishable_abc");
    assert.equal(calls[0].init.headers.Authorization, undefined);
  });

  test("legacy JWT anon keys are also sent as a Bearer token", async () => {
    await rpc("vs_public_state", {}, {}, "POST", { ...env, SUPABASE_KEY: "eyJhbGciOi.x.y" });
    assert.equal(calls[0].init.headers.Authorization, "Bearer eyJhbGciOi.x.y");
  });

  test("rejects functions that are not on the allowlist", async () => {
    for (const fn of ["vs_unknown", "set_admin_pin", "pg_sleep", "tally"]) {
      const res = await rpc(fn);
      assert.equal(res.status, 404, fn);
    }
    // URL normalisation turns this into a static path: refused, never forwarded.
    const res = await worker.fetch(new Request(`${ORIGIN}/api/rpc/../../rest/v1/x`, { method: "POST" }), env);
    assert.ok([404, 405].includes(res.status));
    assert.equal(calls.length, 0);
  });

  test("only POST with JSON from the same origin is accepted", async () => {
    assert.equal((await rpc("vs_public_state", null, {}, "GET")).status, 405);
    assert.equal((await rpc("vs_public_state", {}, { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await rpc("vs_public_state", {}, { Origin: "https://evil.example" })).status, 403);
    assert.equal(calls.length, 0);
  });

  test("rejects malformed bodies and unexpected parameter names", async () => {
    assert.equal((await rpc("vs_public_state", "{not json")).status, 400);
    assert.equal((await rpc("vs_public_state", "[1,2]")).status, 400);
    assert.equal((await rpc("vs_public_state", "null")).status, 400);
    assert.equal((await rpc("vs_admin_state", { "p_token; drop": "x" })).status, 400);
    assert.equal((await rpc("vs_admin_state", { select: "*" })).status, 400);
    assert.equal(calls.length, 0);
  });

  test("rejects oversized bodies", async () => {
    const big = JSON.stringify({ p_photo: "a".repeat(600 * 1024) });
    assert.equal((await rpc("vs_admin_add_candidate", big)).status, 413);
    assert.equal((await rpc("vs_admin_add_candidate", big, { "Content-Length": String(big.length) })).status, 413);
    assert.equal(calls.length, 0);
  });

  test("passes through our own error messages but hides internal database errors", async () => {
    upstream = () => new Response(JSON.stringify({ code: "22023", message: "Pick a time in the future." }), { status: 400 });
    let res = await rpc("vs_admin_set_timer", { p_token: "x" });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { message: "Pick a time in the future." });

    upstream = () => new Response(JSON.stringify({ code: "28000", message: "Your admin session has expired. Please sign in again." }), { status: 403 });
    res = await rpc("vs_admin_state", { p_token: "x" });
    assert.equal(res.status, 403);

    upstream = () => new Response(JSON.stringify({ code: "42P01", message: 'relation "voting.secret" does not exist', hint: "internal" }), { status: 400 });
    res = await rpc("vs_public_state");
    const body = await res.json();
    assert.doesNotMatch(JSON.stringify(body), /voting\.secret|relation/);

    upstream = () => new Response("upstream exploded", { status: 503 });
    res = await rpc("vs_public_state");
    assert.equal(res.status, 502);
  });

  test("network failure to Supabase returns 502", async () => {
    upstream = () => { throw new TypeError("fetch failed"); };
    const res = await rpc("vs_public_state");
    assert.equal(res.status, 502);
  });

  test("missing configuration returns 500 without calling out", async () => {
    const res = await rpc("vs_public_state", {}, {}, "POST", {});
    assert.equal(res.status, 500);
    assert.equal(calls.length, 0);
  });

  test("rate limits sign-in style calls per IP using the auth bucket", async () => {
    const keys = [];
    const e = { ...env, RL_AUTH: { limit: async ({ key }) => { keys.push(key); return { success: false }; } }, RL_API: { limit: async () => ({ success: true }) } };
    const res = await rpc("vs_admin_login", { p_pin: "x" }, {}, "POST", e);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("Retry-After"), "60");
    assert.deepEqual(keys, ["auth:1.2.3.4"]);
    assert.equal(calls.length, 0);
    assert.equal((await rpc("vs_public_state", {}, {}, "POST", e)).status, 200);
  });

  test("a failing rate limiter does not take the site down", async () => {
    const e = { ...env, RL_API: { limit: async () => { throw new Error("boom"); } } };
    assert.equal((await rpc("vs_public_state", {}, {}, "POST", e)).status, 200);
  });

  test("every SQL API function is on the allowlist and vice versa", async () => {
    const { readFileSync } = await import("node:fs");
    const { readdirSync } = await import("node:fs");
    const dir = new URL("../supabase/migrations/", import.meta.url);
    const fns = new Set();
    for (const f of readdirSync(dir).sort()) {
      const t = readFileSync(new URL(f, dir), "utf8");
      for (const m of t.matchAll(/drop function public\.(vs_[a-z_]+)/g)) fns.delete(m[1]);
      for (const m of t.matchAll(/create (?:or replace )?function public\.(vs_[a-z_]+)/g)) fns.add(m[1]);
    }
    assert.deepEqual(Object.keys(RPC).sort(), [...fns].sort());
  });
});
