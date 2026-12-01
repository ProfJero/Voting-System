// Non-destructive smoke test of a deployed instance. It never changes election
// data (it only reads, and signs an admin session in and out).
//   LIVE_URL=https://... ADMIN_PIN=... node tests/live/smoke.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const BASE = (process.env.LIVE_URL || "").replace(/\/+$/, "");
if (!BASE) { console.error("Set LIVE_URL"); process.exit(2); }
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(["PASS", name]); }
  catch (e) { results.push(["FAIL", name, e.message.split("\n")[0]]); }
}
const rpc = (fn, body = {}, headers = {}) => fetch(`${BASE}/api/rpc/${fn}`, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: BASE, ...headers }, body: JSON.stringify(body),
});

await check("home page served with security headers", async () => {
  const r = await fetch(BASE + "/");
  assert.equal(r.status, 200);
  const csp = r.headers.get("content-security-policy") || "";
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(r.headers.get("strict-transport-security") || "", /max-age=/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.match(await r.text(), /<div id="app">/);
});
await check("static assets served (app.js, styles.css, logo.jpg)", async () => {
  for (const p of ["/app.js", "/styles.css", "/logo.jpg"]) assert.equal((await fetch(BASE + p)).status, 200, p);
});
await check("health endpoint", async () => assert.deepEqual(await (await fetch(BASE + "/api/health")).json(), { ok: true }));
await check("Worker reaches Supabase: public state", async () => {
  const r = await rpc("vs_public_state");
  assert.equal(r.status, 200);
  const s = await r.json();
  for (const k of ["voting_open", "results_public", "registered", "voted", "positions", "server_time"]) assert.ok(k in s, k);
  assert.ok(!JSON.stringify(s).includes('"code"'), "no voter codes in public state");
});
await check("cross-site POST is refused", async () => assert.equal((await rpc("vs_public_state", {}, { Origin: "https://evil.example" })).status, 403));
await check("functions outside the allowlist are refused", async () => assert.equal((await rpc("is_admin", {})).status, 404));
await check("GET to the API is refused", async () => assert.equal((await fetch(`${BASE}/api/rpc/vs_public_state`)).status, 405));
await check("wrong voter credentials give a generic error", async () => {
  const r = await (await rpc("vs_voter_login", { p_staff_id: "NOT-A-REAL-ID", p_code: "AAAAAA" })).json();
  assert.equal(r.ok, false);
  assert.equal(r.error, "Staff ID or voting code is incorrect.");
});
await check("forged admin token is refused", async () => {
  const r = await rpc("vs_admin_state", { p_token: "f".repeat(64) });
  assert.equal(r.status, 403);
});
if (process.env.ADMIN_PIN) {
  await check("admin can sign in, read state and sign out; token dies on sign-out", async () => {
    const l = await (await rpc("vs_admin_login", { p_pin: process.env.ADMIN_PIN })).json();
    assert.equal(l.ok, true, l.error);
    const st = await rpc("vs_admin_state", { p_token: l.token });
    assert.equal(st.status, 200);
    assert.ok(Array.isArray((await st.json()).voters));
    await rpc("vs_admin_logout", { p_token: l.token });
    assert.equal((await rpc("vs_admin_state", { p_token: l.token })).status, 403);
  });
}

// Real browser on the live site: phone and desktop.
let pw;
for (const base of [import.meta.url, "file:///opt/node-tools/node_modules/"]) { try { pw = createRequire(base)("playwright"); break; } catch {} }
if (pw) {
  const shots = new URL("../../test-results/live/", import.meta.url).pathname;
  mkdirSync(shots, { recursive: true });
  const browser = await pw.chromium.launch();
  for (const [name, opts] of [["iphone", { ...pw.devices["iPhone 13"] }], ["android-small", { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }], ["desktop", { viewport: { width: 1440, height: 900 } }]]) {
    await check(`browser (${name}): loads with no errors, fits the screen, results open`, async () => {
      const ctx = await browser.newContext(opts);
      await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
      const page = await ctx.newPage();
      const errs = [];
      page.on("console", (m) => { if (m.type() === "error" && !/fonts\.g|ERR_FAILED/.test(m.text())) errs.push(m.text()); });
      page.on("pageerror", (e) => errs.push(e.message));
      await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => console.error("CSP " + e.violatedDirective)));
      await page.goto(BASE + "/");
      await page.locator("html[data-ready]").waitFor({ state: "attached", timeout: 20000 });
      const fit = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, innerWidth) <= document.documentElement.clientWidth);
      assert.ok(fit, "no sideways scrolling");
      await page.getByRole("button", { name: "Continue to ballot" }).waitFor();
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${shots}${name}-login.png` });
      await page.getByRole("button", { name: "Watch live results" }).first().click();
      await page.locator("main h2").first().waitFor();
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${shots}${name}-results.png`, fullPage: true });
      assert.deepEqual(errs, []);
      await ctx.close();
    });
  }
  await browser.close();
}

for (const r of results) console.log(r.join("  "));
const failed = results.filter((r) => r[0] === "FAIL").length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
