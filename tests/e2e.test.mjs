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
  await page.getByLabel("Admin PIN", { exact: true }).fill(PIN);
  await page.getByRole("button", { name: "Sign in as admin" }).click();
  await page.getByRole("heading", { name: "Election overview" }).waitFor();
}
// Admin/voter navigation: a sidebar on desktop, a slide-in menu on small screens.
async function goTab(page, name) {
  const menuBtn = page.getByRole("button", { name: "Open menu" });
  if (await menuBtn.isVisible()) { await menuBtn.click(); await page.waitForTimeout(450); }
  await page.locator("#mnav").getByRole("button", { name, exact: true }).click();
  await page.waitForFunction(() => !document.body.classList.contains("mopen"));
}
async function signOut(page) {
  const b = page.getByRole("button", { name: "Sign out" });
  if (!(await b.isVisible())) { await page.getByRole("button", { name: "Open menu" }).click(); await page.waitForTimeout(450); }
  await b.click();
}
async function voterSignIn(page, sid, code) {
  await page.getByLabel("Staff ID", { exact: true }).fill(sid);
  await page.getByLabel("Voting code", { exact: true }).fill(code);
  await page.getByRole("button", { name: "Continue to ballot" }).click();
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
      if (el.closest(".wrap table,.nav,.ov,[aria-hidden=true],.toys,.thm-pop,.scrim")) return false;
      const b = el.getBoundingClientRect(), cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") return false;
      return b.width > 0 && (b.right > w + 1 || b.left < -1);
    }).slice(0, 5).map((el) => el.tagName + "." + el.className + " " + Math.round(el.getBoundingClientRect().right));
    return { scroll: Math.max(document.documentElement.scrollWidth, innerWidth), w, wide };
  });
  assert.ok(r.scroll <= r.w, `${label}: page scrolls sideways (${r.scroll} > ${r.w})`);
  assert.deepEqual(r.wide, [], `${label}: elements overflow the viewport`);
}

let codes = {};
let receipt = "";

describe("admin journey (desktop)", () => {
  let page;
  before(async () => { page = await newPage({ viewport: { width: 1366, height: 900 } }); });

  test("wrong PIN is refused", async () => {
    await page.getByRole("tab", { name: "Admin" }).click();
    await page.getByLabel("Admin PIN", { exact: true }).fill("wrong-pin");
    await page.getByRole("button", { name: "Sign in as admin" }).click();
    await msg(page).filter({ hasText: "Wrong PIN." }).waitFor();
  });

  test("the PIN field can be shown and hidden", async () => {
    const pin = page.getByLabel("Admin PIN", { exact: true });
    await pin.fill("abc");
    assert.equal(await pin.getAttribute("type"), "password");
    await page.getByRole("button", { name: "Show or hide PIN" }).click();
    assert.equal(await pin.getAttribute("type"), "text");
  });

  test("signs in and sets up positions, candidates (with photo) and voters", async () => {
    await page.getByLabel("Admin PIN", { exact: true }).fill(PIN);
    await page.getByRole("button", { name: "Sign in as admin" }).click();
    await page.getByRole("heading", { name: "Election overview" }).waitFor();

    await goTab(page, "Positions");
    for (const name of ["Welfare Chairperson", "Treasurer"]) {
      await page.getByLabel("Position name").fill(name);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.locator("main").getByText(name, { exact: true }).waitFor();
    }

    await goTab(page, "Candidates");
    const add = async (pos, name, photo) => {
      await page.getByLabel("Position", { exact: true }).selectOption({ label: pos });
      await page.getByLabel("Full name", { exact: true }).fill(name);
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
    await page.locator("td img.av").first().waitFor();
    assert.equal(await page.evaluate(() => window.__xss), undefined, "candidate name must not execute");
    await page.getByRole("searchbox", { name: "Search" }).fill("kofi");
    await page.waitForFunction(() => [...document.querySelectorAll("table.dt tbody tr")].filter((r) => r.offsetParent).length === 1);
    await page.getByRole("searchbox", { name: "Search" }).fill("");

    await goTab(page, "Voters");
    await page.getByText("Or paste a list").click();
    await page.getByLabel("Staff list").fill("Staff ID, Full name, Code\nGH-001, Abena Darko,\nGH-002, Kwame Mensah,\nGH-003, Efua Sarpong,\n<bad>, Nope,");
    await page.getByRole("button", { name: "Preview import" }).click();
    await page.getByText("Preview: pasted list").waitFor();
    await page.getByText("1 skipped").waitFor();
    await page.getByRole("button", { name: "Import 3 voters" }).click();
    await msg(page).filter({ hasText: "3 added, 0 updated" }).waitFor();
    await page.getByRole("button", { name: "Generate missing codes" }).click();
    await msg(page).filter({ hasText: "3 codes generated." }).waitFor();

    await page.getByLabel("Staff ID", { exact: true }).fill("GH-004");
    await page.getByLabel("Full name", { exact: true }).fill("Yaw Asante");
    await page.getByLabel("Voting code (optional)").fill("my code 4");
    await page.getByRole("button", { name: "Add voter" }).click();
    await msg(page).filter({ hasText: "Yaw Asante added. Voting code: MYCODE4" }).waitFor();

    const rows = await page.locator("table.dt").filter({ has: page.locator("th", { hasText: "Status" }) }).locator("tbody tr").evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((c) => c.textContent.trim())));
    for (const r of rows) codes[r[0]] = r[2];
    assert.deepEqual(Object.keys(codes).sort(), ["GH-001", "GH-002", "GH-003", "GH-004"]);
    assert.equal(codes["GH-004"], "MYCODE4");
  });

  test("opens voting and sets a closing timer", async () => {
    await goTab(page, "Overview");
    await page.getByRole("button", { name: "Open voting" }).first().click();
    await msg(page).filter({ hasText: "Voting is open." }).waitFor();
    const t = new Date(Date.now() + 2 * 3600e3 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    await page.getByLabel("Close voting at").fill(t);
    await page.getByRole("button", { name: "Set timer" }).click();
    await msg(page).filter({ hasText: "Timer set." }).waitFor();
    await page.locator(".cdb.live").first().waitFor();
  });

  test("positions are locked while voting is open", async () => {
    await goTab(page, "Positions");
    await page.getByText("positions and candidates are locked").waitFor();
    await page.getByLabel("Position name").fill("Secretary");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await msg(page).filter({ hasText: "Close voting before changing" }).waitFor();
  });

  test("theme: dark mode and colour are applied and remembered", async () => {
    await page.locator(".sdf").getByRole("button", { name: "Change theme" }).click();
    await page.locator(".sdf .thm-pop").getByRole("button", { name: "Dark" }).click();
    await page.locator(".sdf .thm-pop").getByRole("button", { name: "Ocean" }).click();
    assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.accent]), ["dark", "ocean"]);
    await page.reload();
    await page.getByRole("heading", { name: "Positions", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    await page.screenshot({ path: SHOTS + "admin-dark-ocean.png" });
    await page.locator(".sdf").getByRole("button", { name: "Change theme" }).click();
    await page.locator(".sdf .thm-pop").getByRole("button", { name: "Light" }).click();
    await page.locator(".sdf .thm-pop").getByRole("button", { name: "Forest" }).click();
  });

  after(async () => { await page.close(); });
});

describe("voter journey (mobile)", () => {
  test("wrong code is refused with a clear message", async () => {
    const page = await newPage({ ...devices["iPhone 13"] });
    await voterSignIn(page, "GH-001", "AAAAAA");
    await msg(page).filter({ hasText: "Staff ID or voting code is incorrect." }).waitFor();
    await page.close();
  });

  test("votes on a phone, gets a receipt, and cannot vote again", async () => {
    const page = await newPage({ ...devices["iPhone 13"] });
    await voterSignIn(page, "gh 001", codes["GH-001"].toLowerCase());
    await page.getByRole("heading", { name: "Your ballot" }).waitFor();
    await page.locator(".cdb.live").waitFor();
    await page.getByRole("radio", { name: "Ama Mensah" }).click();
    await page.getByRole("radio", { name: "Kofi Boateng" }).click();
    await page.getByText("2 of 2 answered").waitFor();
    const submit = page.getByRole("button", { name: "Submit vote" });
    await settle(page);
    const box = await submit.boundingBox();
    assert.ok(box.y + box.height <= 844, "submit bar must be on screen");
    await settle(page); await page.screenshot({ path: SHOTS + "voter-ballot-iphone13.png", fullPage: true });
    await submit.click();
    await page.keyboard.press("Escape");
    await page.locator(".ov").waitFor({ state: "detached" });
    await submit.click();
    await confirm(page, "Submit vote");
    await page.getByRole("heading", { name: /Thank you, Abena Darko!/ }).waitFor();
    receipt = (await page.locator(".rcp b").textContent()).trim();
    assert.match(receipt, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
    await settle(page); await page.screenshot({ path: SHOTS + "voter-thanks-iphone13.png" });

    await page.getByRole("button", { name: "See live results" }).click();
    await page.getByLabel("Receipt").fill(receipt.toLowerCase());
    await page.getByRole("button", { name: "Check receipt" }).click();
    await page.getByText("Receipt found.").waitFor();
    await page.getByLabel("Receipt").fill("00000-00000");
    await page.getByRole("button", { name: "Check receipt" }).click();
    await page.getByText("No ballot matches this receipt.").waitFor();

    await page.getByRole("button", { name: "Back to sign-in" }).click();
    await voterSignIn(page, "GH-001", codes["GH-001"]);
    await msg(page).filter({ hasText: "already been used" }).waitFor();
    await page.close();
  });

  test("signing out releases the code; a closed tab keeps it used until the admin resets it", async () => {
    const page = await newPage({ viewport: { width: 768, height: 1024 } });
    await voterSignIn(page, "GH-004", "mycode4");
    await page.getByRole("heading", { name: "Your ballot" }).waitFor();
    // Ballot numbers are shown on each candidate.
    await page.getByRole("radio", { name: "Ballot number 1, Ama Mensah" }).getByText("No. 1").waitFor();
    await signOut(page);
    await page.waitForTimeout(300);
    await voterSignIn(page, "GH-004", "MYCODE4");
    await page.getByRole("heading", { name: "Your ballot" }).waitFor();
    await page.close(); // tab closed without signing out: the code stays used

    const page2 = await newPage({ viewport: { width: 768, height: 1024 } });
    await voterSignIn(page2, "GH-004", "MYCODE4");
    await msg(page2).filter({ hasText: "already been used to sign in" }).waitFor();

    const admin = await newPage({ viewport: { width: 1280, height: 900 } });
    await adminSignIn(admin);
    await goTab(admin, "Voters");
    await admin.getByText("Signed in, not voted").waitFor();
    await admin.getByText("Recent access activity").waitFor();
    await admin.locator("table.dt", { hasText: "Detail" }).getByText("Code already used to sign in").first().waitFor();
    await admin.locator("table.dt", { hasText: "Detail" }).getByText("Signed out without voting, code released").first().waitFor();
    await admin.getByRole("button", { name: "Reset sign-in" }).click();
    await confirm(admin, "Reset sign-in");
    await msg(admin).filter({ hasText: "Sign-in reset." }).waitFor();
    await admin.close();

    await voterSignIn(page2, "GH-004", "MYCODE4");
    await page2.getByRole("heading", { name: "Your ballot" }).waitFor();
    await page2.close();
  });

  test("a second voter can abstain on a position", async () => {
    const page = await newPage({ viewport: { width: 768, height: 1024 } });
    await voterSignIn(page, "GH-002", codes["GH-002"]);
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
    await page.locator(".pc", { hasText: "Welfare Chairperson" }).locator(".rk", { hasText: "Ama Mensah" }).getByText("100.0%").waitFor();
    await page.locator(".pc", { hasText: "Treasurer" }).locator(".rk", { hasText: "Kofi Boateng" }).getByText("50.0%").waitFor();
    await page.locator(".kpi", { hasText: "Votes cast" }).getByText("2", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    await page.close();
  });

  test("admin vote log lists each ballot with the voter's choices", async () => {
    const page = await newPage({ viewport: { width: 1280, height: 900 } });
    await adminSignIn(page);
    await goTab(page, "Vote log");
    const row = page.locator("table.dt tbody tr", { hasText: "Abena Darko" });
    await row.getByText("Ama Mensah").waitFor();
    await row.getByText(receipt).waitFor();
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download CSV" }).click()]);
    const csv = readFileSync(await dl.path(), "utf8");
    assert.match(csv, /GH-001,Abena Darko,Ama Mensah,Kofi Boateng,/);
    await page.close();
  });

  test("admin closes voting, downloads CSV, and hides results from the public", async () => {
    const page = await newPage({ viewport: { width: 1280, height: 900 } });
    await adminSignIn(page);
    await page.getByRole("button", { name: "Close voting" }).first().click();
    await confirm(page, "Close voting");
    await msg(page).filter({ hasText: "Voting is closed." }).waitFor();

    await goTab(page, "Results");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download (CSV)" }).click()]);
    const csv = readFileSync(await dl.path(), "utf8");
    assert.match(csv, /Welfare Chairperson,Ama Mensah,1,100\.0%,Winner/);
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
    await voterSignIn(page, "GH-003", codes["GH-003"]);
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
    ["desktop-1440x900", { width: 1440, height: 900, deviceScaleFactor: 1 }],
    ["desktop-1920", { width: 1920, height: 1080, deviceScaleFactor: 1 }],
  ];

  before(async () => {
    // Re-open voting with a timer so ballot + countdown are on screen.
    const tok = (await (await fetch(app.url + "/api/rpc/vs_admin_login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_pin: PIN }) })).json()).token;
    const r = (fn, a) => fetch(app.url + "/api/rpc/" + fn, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ p_token: tok, ...a }) });
    await r("vs_admin_set_voting", { p_open: true });
    await r("vs_admin_set_timer", { p_ends_at: new Date(Date.now() + 3 * 86400e3).toISOString() });
    await r("vs_admin_import_voters", { p_rows: Array.from({ length: 12 }, (_, i) => ({ staff_id: `RS-${i}`, name: "Responsive Tester " + i })), p_update: true, p_source: "test" });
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
      // Nothing in the sign-in panel may be cut off by its rounded container.
      await settle(page);
      const clipped = await page.evaluate(() => {
        const side = document.querySelector(".lg .side"), sb = side.getBoundingClientRect();
        return [...side.children].filter((el) => getComputedStyle(el).display !== "none").map((el) => [el.className, Math.round(el.getBoundingClientRect().bottom - sb.bottom)]).filter((x) => x[1] > 1);
      });
      assert.deepEqual(clipped, [], `${name}: sign-in panel content is clipped`);
      const btn = page.getByRole("button", { name: "Continue to ballot" });
      await btn.scrollIntoViewIfNeeded();
      assert.ok(await btn.isVisible(), "sign-in button reachable");
      await settle(page); await page.screenshot({ path: `${SHOTS}${name}-1-login.png` });

      // Ballot.
      const id = `RS-${SIZES.findIndex((s) => s[0] === name)}`;
      await voterSignIn(page, id, codes[id]);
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
      await signOut(page);
      await page.getByRole("button", { name: "Watch live results" }).first().click();
      await page.getByRole("heading", { name: "Live election results" }).waitFor();
      await assertFits(page, `${name} results`);
      await settle(page); await page.screenshot({ path: `${SHOTS}${name}-3-results.png`, fullPage: true });

      // Admin screens.
      await page.getByRole("button", { name: "Back to sign-in" }).click();
      await adminSignIn(page);
      for (const tab of ["Overview", "Candidates", "Voters", "Results", "Vote log", "Settings"]) {
        await goTab(page, tab);
        await page.getByRole("heading", { name: { Overview: "Election overview", Voters: "Voters and codes", Results: "Live election results" }[tab] || tab, exact: true }).first().waitFor();
        await assertFits(page, `${name} admin ${tab}`);
        if (tab === "Overview" || tab === "Voters") { await settle(page); await page.screenshot({ path: `${SHOTS}${name}-4-admin-${tab.toLowerCase()}.png`, fullPage: true }); }
      }
      if (width <= 900) {
        await page.getByRole("button", { name: "Open menu" }).click();
        await page.waitForTimeout(500);
        await page.screenshot({ path: `${SHOTS}${name}-5-menu.png` });
        await page.getByRole("button", { name: "Close menu" }).click();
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
