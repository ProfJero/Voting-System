// End-to-end tests: real browser -> real Worker -> PostgREST stand-in -> real SQL.
// Covers the admin and voter journeys, security in the browser (XSS, CSP),
// and responsive layout from small phones to large desktops.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { startDb } from "./support/db.mjs";
import { startFakePostgrest } from "./support/fake-postgrest.mjs";
import { serveWorker } from "./support/node-worker.mjs";

function loadPlaywright() {
  for (const base of [import.meta.url, "file:///opt/node-tools/node_modules/"]) {
    try { return createRequire(base)("playwright"); } catch { /* try next */ }
  }
  throw new Error("Playwright is not installed");
}
const { chromium, devices } = loadPlaywright();

const SHOTS = new URL("../test-results/screens/", import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });
const PIN = "test-pin-123";
const XSS = `<img src=x onerror="window.__xss=1">Evil`;

let db, api, app, browser;
const problems = []; // console errors and CSP violations from every page

before(async () => {
  db = startDb(54330);
  api = await startFakePostgrest(db.pool);
  app = await serveWorker({ SUPABASE_URL: api.url, SUPABASE_KEY: api.key });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await app?.close();
  await api?.close();
  await db?.stop();
});

async function newPage(opts = {}) {
  const ctx = await browser.newContext({ acceptDownloads: true, ...opts });
  // Third-party fonts are optional; keep tests hermetic.
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  const page = await ctx.newPage();
  // Expected 400/403 API answers (e.g. "Close voting first") are logged by Chrome; they are not bugs.
  page.on("console", (m) => { if (m.type() === "error" && !/fonts\.g|ERR_FAILED|status of 40[03]/.test(m.text())) problems.push(m.text()); });
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => console.error("CSP violation: " + e.violatedDirective + " " + e.blockedURI)));
  await page.goto(app.url);
  await page.locator("html[data-ready]").waitFor({ state: "attached" });
  return page;
}
const msg = (page) => page.locator(".msg").first();
// Wait for entrance animations so screenshots show the settled page.
const settle = (page) => page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));

async function adminSignIn(page) {
  await page.getByRole("tab", { name: "Admin" }).click();
  await page.getByLabel("Admin PIN").fill(PIN);
  await page.getByRole("button", { name: "Sign in as admin" }).click();
  await page.getByRole("heading", { name: "Overview" }).waitFor();
}
async function confirm(page, name) {
  await page.locator(".ov").getByRole("button", { name }).click();
  await page.locator(".ov").waitFor({ state: "detached" });
}

// No horizontal scrolling, and nothing wider than the viewport.
async function assertFits(page, label) {
  // Mobile browsers widen the layout viewport if anything overflows, so check innerWidth too.
  const r = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const wide = [...document.querySelectorAll("body *")].filter((el) => {
      if (el.closest(".wrap table,.nav .nb,.ov,[aria-hidden=true],.toys,.drop")) return false;
      const b = el.getBoundingClientRect();
      return b.width > 0 && (b.right > w + 1 || b.left < -1);
    }).slice(0, 5).map((el) => el.tagName + "." + el.className + " " + Math.round(el.getBoundingClientRect().right));
    return { scroll: Math.max(document.documentElement.scrollWidth, innerWidth), w, wide };
  });
  assert.ok(r.scroll <= r.w, `${label}: page scrolls sideways (${r.scroll} > ${r.w})`);
  assert.deepEqual(r.wide, [], `${label}: elements overflow the viewport`);
}

let codes = {};

describe("admin journey (desktop)", () => {
  let page;
  before(async () => { page = await newPage({ viewport: { width: 1366, height: 900 } }); });

  test("wrong PIN is refused", async () => {
    await page.getByRole("tab", { name: "Admin" }).click();
    await page.getByLabel("Admin PIN").fill("wrong-pin");
    await page.getByRole("button", { name: "Sign in as admin" }).click();
    await assert.doesNotReject(msg(page).filter({ hasText: "Wrong PIN." }).waitFor());
  });

  test("signs in and sets up positions, candidates (with photo) and voters", async () => {
    await page.getByLabel("Admin PIN").fill(PIN);
    await page.getByRole("button", { name: "Sign in as admin" }).click();
    await page.getByRole("heading", { name: "Overview" }).waitFor();

    await page.getByRole("button", { name: "Positions" }).click();
    for (const name of ["Welfare Chairperson", "Treasurer"]) {
      await page.getByLabel("Position name").fill(name);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByText(name, { exact: true }).waitFor();
    }

    await page.getByRole("button", { name: "Candidates" }).click();
    const add = async (pos, name, photo) => {
      await page.getByLabel("Position").selectOption({ label: pos });
      await page.getByLabel("Full name").fill(name);
      if (photo) {
        await page.getByLabel("Photo (optional)").setInputFiles(photo);
        await page.locator("#pv img").waitFor();
      }
      await page.getByRole("button", { name: "Add candidate" }).click();
      await page.locator("td b", { hasText: name }).first().waitFor();
    };
    await add("Welfare Chairperson", "Ama Mensah", new URL("../public/logo.jpg", import.meta.url).pathname);
    await add("Welfare Chairperson", XSS);
    await add("Treasurer", "Kofi Boateng");
    await add("Treasurer", "Esi Owusu");
    await page.locator("td img.av").first().waitFor(); // photo round-trips through the API
    assert.equal(await page.evaluate(() => window.__xss), undefined, "candidate name must not execute");

    await page.getByRole("button", { name: "Voters" }).click();
    await page.getByLabel("Staff list").fill("GH-001, Abena Darko\nGH-002, Kwame Mensah\nGH-003, Efua Sarpong\n<bad>, Nope");
    await page.getByRole("button", { name: "Add to register" }).click();
    await msg(page).filter({ hasText: "3 staff added." }).waitFor();
    await msg(page).filter({ hasText: "1 skipped" }).waitFor();
    await page.getByRole("button", { name: "Generate missing codes" }).click();
    await msg(page).filter({ hasText: "3 codes generated." }).waitFor();
    const rows = await page.locator("tbody tr").evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((c) => c.textContent.trim())));
    for (const r of rows) codes[r[0]] = r[2];
    assert.equal(Object.keys(codes).length, 3);
    for (const c of Object.values(codes)) assert.match(c, /^[A-HJ-NP-Z2-9]{6}$/);
  });

  test("opens voting and sets a closing timer", async () => {
    await page.getByRole("button", { name: "Overview" }).click();
    await page.getByRole("button", { name: "Open voting" }).click();
    await msg(page).filter({ hasText: "Voting is open." }).waitFor();
    const t = new Date(Date.now() + 2 * 3600e3 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    await page.getByLabel("Close voting at").fill(t);
    await page.getByRole("button", { name: "Set timer" }).click();
    await msg(page).filter({ hasText: "Timer set." }).waitFor();
    await page.locator(".cdb.live").first().waitFor();
  });

  test("positions are locked while voting is open", async () => {
    await page.getByRole("button", { name: "Positions" }).click();
    await page.getByText("positions and candidates are locked").waitFor();
    await page.getByLabel("Position name").fill("Secretary");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await msg(page).filter({ hasText: "Close voting before changing" }).waitFor();
  });

  test("admin session survives a reload in the same tab", async () => {
    await page.reload();
    await page.getByRole("heading", { name: "Positions", exact: true }).waitFor();
  });

  after(async () => { await page.close(); });
});

describe("voter journey (mobile)", () => {
  test("wrong code is refused with a clear message", async () => {
    const page = await newPage({ ...devices["iPhone 13"] });
    await page.getByLabel("Staff ID").fill("GH-001");
    await page.getByLabel("Voting code").fill("AAAAAA");
    await page.getByRole("button", { name: "Continue to ballot" }).click();
    await msg(page).filter({ hasText: "Staff ID or voting code is incorrect." }).waitFor();
    await page.close();
  });

  test("votes on a phone, sees thank-you, and cannot vote again", async () => {
    const page = await newPage({ ...devices["iPhone 13"] });
    await page.getByLabel("Staff ID").fill("gh-001");
    await page.getByLabel("Voting code").fill(codes["GH-001"].toLowerCase());
    await page.getByRole("button", { name: "Continue to ballot" }).click();
    await page.getByRole("heading", { name: "Your ballot" }).waitFor();
    await page.locator(".cdb.live").waitFor(); // countdown visible to voters
    await settle(page); await page.screenshot({ path: SHOTS + "voter-ballot-iphone13.png", fullPage: true });

    await page.getByRole("radio", { name: "Ama Mensah" }).click();
    await page.getByRole("radio", { name: "Kofi Boateng" }).click();
    await page.getByText("2 of 2 answered").waitFor();
    const submit = page.getByRole("button", { name: "Submit vote" });
    assert.ok(await submit.isVisible());
    const box = await submit.boundingBox();
    assert.ok(box.y + box.height <= 844, "submit bar must be on screen");
    await submit.click();
    await page.keyboard.press("Escape"); // cancel works
    await page.locator(".ov").waitFor({ state: "detached" });
    await submit.click();
    await confirm(page, "Submit vote");
    await page.getByRole("heading", { name: /Thank you, Abena Darko!/ }).waitFor();

    await page.getByRole("button", { name: "Finish" }).click();
    await page.getByLabel("Staff ID").fill("GH-001");
    await page.getByLabel("Voting code").fill(codes["GH-001"]);
    await page.getByRole("button", { name: "Continue to ballot" }).click();
    await msg(page).filter({ hasText: "already been used" }).waitFor();
    await page.close();
  });

  test("a second voter can abstain on a position", async () => {
    const page = await newPage({ viewport: { width: 768, height: 1024 } });
    await page.getByLabel("Staff ID").fill("GH-002");
    await page.getByLabel("Voting code").fill(codes["GH-002"]);
    await page.getByRole("button", { name: "Continue to ballot" }).click();
    await page.getByRole("radio", { name: "Esi Owusu" }).click();
    await page.getByRole("button", { name: "Submit vote" }).click();
    await page.getByText("1 position(s) have no selection").waitFor();
    await confirm(page, "Submit vote");
    await page.getByRole("heading", { name: /Thank you/ }).waitFor();
    await page.close();
  });
});

describe("results", () => {
  test("public results show live counts without signing in", async () => {
    const page = await newPage({ viewport: { width: 390, height: 844 } });
    await page.getByRole("button", { name: "Watch live results" }).first().click();
    await page.getByRole("heading", { name: "Live election results" }).waitFor();
    const card = page.locator(".pc", { hasText: "Welfare Chairperson" });
    await card.locator(".rk", { hasText: "Ama Mensah" }).getByText("1 · 100.0%").waitFor();
    await page.locator(".pc", { hasText: "Treasurer" }).locator(".rk", { hasText: "Kofi Boateng" }).getByText("1 · 50.0%").waitFor();
    await page.locator(".kpi", { hasText: "Votes cast" }).getByText("2", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    await page.close();
  });

  test("admin closes voting, downloads CSV, and hides results from the public", async () => {
    const page = await newPage({ viewport: { width: 1280, height: 900 } });
    await adminSignIn(page);
    await page.getByRole("button", { name: "Close voting" }).click();
    await confirm(page, "Close voting");
    await msg(page).filter({ hasText: "Voting is closed." }).waitFor();

    await page.getByRole("button", { name: "Results", exact: true }).click();
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download (CSV)" }).click()]);
    const csv = readFileSync(await dl.path(), "utf8");
    assert.match(csv, /Welfare Chairperson,Ama Mensah,1,100\.0%,Winner/);
    assert.match(csv, /Treasurer,No selection \(abstained\),0/);
    assert.match(csv, /Votes cast,2/);

    await page.getByRole("button", { name: "Unpublish" }).click();
    await confirm(page, "Hide results");
    await msg(page).filter({ hasText: "hidden from the public" }).waitFor();

    const pub = await newPage({ viewport: { width: 390, height: 844 } });
    await pub.getByRole("button", { name: "Watch live results" }).first().click();
    await pub.getByRole("heading", { name: "Results are hidden" }).waitFor();
    await pub.close();

    await page.getByRole("button", { name: "Publish results" }).click();
    await confirm(page, "Publish results");
    await page.close();
  });

  test("voting closed: voters are turned away", async () => {
    const page = await newPage();
    await page.getByLabel("Staff ID").fill("GH-003");
    await page.getByLabel("Voting code").fill(codes["GH-003"]);
    await page.getByRole("button", { name: "Continue to ballot" }).click();
    await msg(page).filter({ hasText: "Voting is closed" }).waitFor();
    await page.close();
  });
});

describe("responsive layout", () => {
  const SIZES = [
    ["phone-320", { width: 320, height: 568, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ["phone-375", { width: 375, height: 667, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ["phone-412", { width: 412, height: 915, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ["tablet-768", { width: 768, height: 1024, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ["tablet-landscape-1024", { width: 1024, height: 768, deviceScaleFactor: 1 }],
    ["laptop-1366", { width: 1366, height: 768, deviceScaleFactor: 1 }],
    ["desktop-1920", { width: 1920, height: 1080, deviceScaleFactor: 1 }],
  ];

  before(async () => {
    // Re-open voting with a timer so ballot + countdown are on screen.
    const tok = (await (await fetch(app.url + "/api/rpc/vs_admin_login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_pin: PIN }) })).json()).token;
    const r = (fn, a) => fetch(app.url + "/api/rpc/" + fn, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_token: tok, ...a }) });
    await r("vs_admin_set_voting", { p_open: true });
    await r("vs_admin_set_timer", { p_ends_at: new Date(Date.now() + 3 * 86400e3).toISOString() });
    await r("vs_admin_add_voters", { p_voters: Array.from({ length: 7 }, (_, i) => ({ staff_id: `RS-${i}`, name: "Responsive Tester " + i })) });
    await r("vs_admin_generate_missing_codes", {});
    const st = await (await r("vs_admin_state", {})).json();
    for (const v of st.voters) codes[v.staff_id] = v.code;
  });

  for (const [name, vp] of SIZES) {
    test(`${name}: every screen fits and the main actions are reachable`, async () => {
      const { width, height, ...rest } = vp;
      const page = await newPage({ viewport: { width, height }, ...rest });

      // Sign-in screen: form must be fully reachable (nothing clipped).
      await assertFits(page, `${name} login`);
      const btn = page.getByRole("button", { name: "Continue to ballot" });
      await btn.scrollIntoViewIfNeeded();
      assert.ok(await btn.isVisible(), "sign-in button reachable");
      await settle(page); await page.screenshot({ path: `${SHOTS}${name}-1-login.png` });

      // Ballot.
      const id = `RS-${SIZES.findIndex((s) => s[0] === name)}`;
      await page.getByLabel("Staff ID").fill(id);
      await page.getByLabel("Voting code").fill(codes[id]);
      await btn.click();
      await page.getByRole("heading", { name: "Your ballot" }).waitFor();
      await assertFits(page, `${name} ballot`);
      const sub = page.getByRole("button", { name: "Submit vote" });
      // Let the bar finish its slide-in animation before measuring it.
      await page.locator(".bar2").evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished)));
      const b = await sub.boundingBox();
      const vh = await page.evaluate(() => innerHeight);
      assert.ok(b && b.y >= 0 && b.y + b.height <= vh, "sticky submit bar on screen " + JSON.stringify({ b, vh }));
      await settle(page); await page.screenshot({ path: `${SHOTS}${name}-2-ballot.png`, fullPage: true });

      // Public results.
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByRole("button", { name: "Watch live results" }).first().click();
      await page.getByRole("heading", { name: "Live election results" }).waitFor();
      await assertFits(page, `${name} results`);
      await settle(page); await page.screenshot({ path: `${SHOTS}${name}-3-results.png`, fullPage: true });

      // Admin screens.
      await page.getByRole("button", { name: "Back to sign-in" }).click();
      await adminSignIn(page);
      for (const tab of ["Overview", "Candidates", "Voters", "Results", "Settings"]) {
        const t = page.getByRole("button", { name: tab, exact: true });
        await t.scrollIntoViewIfNeeded();
        await t.click();
        await page.getByRole("heading", { name: tab === "Voters" ? "Voters and codes" : tab === "Results" ? "Live election results" : tab, exact: true }).first().waitFor();
        await assertFits(page, `${name} admin ${tab}`);
        if (tab === "Overview" || tab === "Voters") await settle(page); await page.screenshot({ path: `${SHOTS}${name}-4-admin-${tab.toLowerCase()}.png`, fullPage: true });
      }
      await page.close();
    });
  }
});

describe("browser hygiene", () => {
  test("no console errors, page errors or CSP violations occurred in any test", () => {
    assert.deepEqual(problems, []);
  });
});
