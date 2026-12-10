// Database tests: run the real migrations on a local Postgres with Supabase-like
// roles and exercise every function as the public `anon` role.
import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { startDb, call, resetData } from "./support/db.mjs";

let db, pool;
before(() => { db = startDb(54329); pool = db.pool; });
after(async () => { await db.stop(); });
beforeEach(async () => { await resetData(pool); await pool.query("delete from voting.access_log"); });

const PIN = "test-pin-123";
const login = async () => (await call(pool, "vs_admin_login", { p_pin: PIN })).token;
const rejects = (p, re) => assert.rejects(p, (e) => { assert.match(e.message, re); return true; });
const one = async (sql) => (await pool.query(sql)).rows[0];

// Build an election: 2 positions, 2 candidates each, n voters with generated codes.
async function setup(tok, n = 3) {
  const p1 = await call(pool, "vs_admin_add_position", { p_token: tok, p_name: "Chairperson" });
  const p2 = await call(pool, "vs_admin_add_position", { p_token: tok, p_name: "Treasurer" });
  const add = (pos, name) => call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: pos, p_name: name, p_photo: null });
  const c = { a: await add(p1, "Ama Mensah"), b: await add(p1, "Kofi Boateng"), x: await add(p2, "Esi Owusu"), y: await add(p2, "Yaw Asante") };
  const rows = Array.from({ length: n }, (_, i) => ({ staff_id: `GH-00${i + 1}`, name: `Staff ${i + 1}` }));
  await call(pool, "vs_admin_import_voters", { p_token: tok, p_rows: rows, p_update: true, p_source: "test" });
  await call(pool, "vs_admin_generate_missing_codes", { p_token: tok });
  const st = await call(pool, "vs_admin_state", { p_token: tok });
  const codes = Object.fromEntries(st.voters.map((v) => [v.staff_id, v.code]));
  return { p1, p2, c, codes };
}
const open = (tok) => call(pool, "vs_admin_set_voting", { p_token: tok, p_open: true });
const close = (tok) => call(pool, "vs_admin_set_voting", { p_token: tok, p_open: false });
const voterLogin = (sid, code) => call(pool, "vs_voter_login", { p_staff_id: sid, p_code: code });
async function vote(sid, code, picks) {
  const l = await voterLogin(sid, code);
  assert.equal(l.ok, true, l.error);
  return call(pool, "vs_cast_vote", { p_staff_id: sid, p_token: l.token, p_picks: picks });
}

describe("security: database access", () => {
  test("anon cannot read any voting table directly", async () => {
    for (const t of ["config", "positions", "candidates", "voters", "ballots", "admin_sessions", "admin_throttle", "access_log"]) {
      const c = await pool.connect();
      try {
        await c.query("begin; set local role anon");
        await assert.rejects(c.query(`select * from voting.${t}`), /permission denied/);
      } finally { await c.query("rollback"); c.release(); }
    }
  });

  test("anon cannot call internal helpers such as voting.set_admin_pin", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin; set local role anon");
      await assert.rejects(c.query("select voting.set_admin_pin('hacked-pin-1')"), /permission denied/);
    } finally { await c.query("rollback"); c.release(); }
  });

  test("every table has RLS enabled and every function pins an empty search_path", async () => {
    const { rows: t } = await pool.query(`select relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='voting' and c.relkind='r' and not c.relrowsecurity`);
    assert.deepEqual(t, []);
    const { rows: f } = await pool.query(`select p.proname, p.prosecdef, p.proconfig, p.provolatile from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='public' and p.proname like 'vs\\_%') or n.nspname='voting'`);
    assert.ok(f.length >= 30);
    for (const r of f) {
      assert.deepEqual(r.proconfig, ['search_path=""'], `${r.proname} should pin search_path`);
      if (r.provolatile !== "i") assert.equal(r.prosecdef, true, `${r.proname} should be security definer`);
    }
  });

  test("only vs_* functions are executable by anon in the API schema", async () => {
    const { rows } = await pool.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname in ('public','voting') and has_function_privilege('anon', p.oid, 'execute') and p.proname not like 'vs\\_%'`);
    assert.deepEqual(rows, []);
  });
});

describe("security: admin authentication", () => {
  test("PIN is stored as a bcrypt hash and session tokens are stored hashed", async () => {
    const tok = await login();
    const cfg = await one("select admin_pin_hash from voting.config");
    assert.match(cfg.admin_pin_hash, /^\$2[aby]\$10\$/);
    assert.match(tok, /^[0-9a-f]{64}$/);
    const { rows } = await pool.query("select token_hash from voting.admin_sessions");
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].token_hash, tok);
  });

  test("admin functions reject missing, malformed, forged and expired tokens", async () => {
    for (const t of [null, "", "' or 1=1 --", "f".repeat(64)]) {
      for (const [fn, a] of [["vs_admin_state", {}], ["vs_admin_add_position", { p_name: "X" }], ["vs_admin_reset_votes", {}],
        ["vs_admin_import_voters", { p_rows: [], p_update: true, p_source: "x" }], ["vs_admin_add_voter", { p_staff_id: "A1", p_name: "A", p_code: null }],
        ["vs_admin_reset_signin", { p_staff_id: "A1" }]]) {
        await rejects(call(pool, fn, { p_token: t, ...a }), /session has expired/);
      }
    }
    const tok = await login();
    await pool.query("update voting.admin_sessions set expires_at = now() - interval '1 second'");
    await rejects(call(pool, "vs_admin_state", { p_token: tok }), /session has expired/);
  });

  test("5 wrong PINs lock admin sign-in, even with the right PIN, until the lock expires", async () => {
    for (let i = 0; i < 5; i++) await call(pool, "vs_admin_login", { p_pin: "wrong" + i });
    assert.match((await call(pool, "vs_admin_login", { p_pin: PIN })).error, /paused/);
    await pool.query("update voting.admin_throttle set locked_until = now() - interval '1 second'");
    assert.equal((await call(pool, "vs_admin_login", { p_pin: PIN })).ok, true);
  });

  test("logout invalidates the token; PIN change needs the current PIN and signs out others", async () => {
    const a = await login(), b = await login();
    await call(pool, "vs_admin_logout", { p_token: b });
    await rejects(call(pool, "vs_admin_state", { p_token: b }), /session has expired/);
    const c = await login();
    await rejects(call(pool, "vs_admin_change_pin", { p_token: a, p_current_pin: "bad", p_new_pin: "new-pin-456" }), /current PIN is wrong/);
    await rejects(call(pool, "vs_admin_change_pin", { p_token: a, p_current_pin: PIN, p_new_pin: "short" }), /8 to 72/);
    await call(pool, "vs_admin_change_pin", { p_token: a, p_current_pin: PIN, p_new_pin: "new-pin-456" });
    await rejects(call(pool, "vs_admin_state", { p_token: c }), /session has expired/);
    assert.equal((await call(pool, "vs_admin_login", { p_pin: "new-pin-456" })).ok, true);
  });
});

describe("security: voters", () => {
  test("unknown staff ID and wrong code give the same message; the admin log tells them apart", async () => {
    const tok = await login(); const { codes } = await setup(tok); await open(tok);
    const a = await voterLogin("NOPE-1", "AAAAAA");
    const b = await voterLogin("GH-001", codes["GH-002"]);
    assert.deepEqual(a, b);
    assert.equal(a.ok, false);
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    const details = st.log.map((l) => `${l.ev}:${l.staff_id}:${l.detail}`);
    assert.ok(details.includes("no:NOPE-1:Not on the register"));
    assert.ok(details.includes("no:GH-001:Wrong code"));
  });

  test("5 wrong codes lock a voter, even with the right code; a new code unlocks", async () => {
    const tok = await login(); const { codes } = await setup(tok); await open(tok);
    for (let i = 0; i < 5; i++) await voterLogin("GH-001", "ZZZZZ" + i);
    assert.match((await voterLogin("GH-001", codes["GH-001"])).error, /Too many wrong attempts/);
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.equal(st.voters.find((v) => v.staff_id === "GH-001").locked, true);
    assert.ok(st.log.some((l) => l.ev === "lock" && l.staff_id === "GH-001"));
    const code = await call(pool, "vs_admin_generate_code", { p_token: tok, p_staff_id: "GH-001" });
    assert.equal((await voterLogin("GH-001", code)).ok, true);
  });

  test("a code is used up at sign-in; only an admin reset allows signing in again", async () => {
    const tok = await login(); const { codes } = await setup(tok); await open(tok);
    const first = await voterLogin("GH-001", codes["GH-001"]);
    assert.equal(first.ok, true);
    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.match((await voterLogin("GH-001", codes["GH-001"])).error, /already been used to sign in/);
    let st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.equal(st.voters.find((v) => v.staff_id === "GH-001").claimed, true);
    await call(pool, "vs_admin_reset_signin", { p_token: tok, p_staff_id: "GH-001" });
    const again = await voterLogin("GH-001", codes["GH-001"]);
    assert.equal(again.ok, true);
    // The earlier ballot session no longer works.
    const r = await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_token: first.token, p_picks: {} });
    assert.match(r.error, /session is not valid/);
    st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.ok(st.log.some((l) => l.ev === "rst"));
  });

  test("signing out without voting releases the code; forged or used sessions cannot", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    const l = await voterLogin("GH-001", codes["GH-001"]);
    assert.deepEqual(await call(pool, "vs_voter_signout", { p_staff_id: "GH-001", p_token: "b".repeat(64) }), { ok: false });
    assert.deepEqual(await call(pool, "vs_voter_signout", { p_staff_id: "GH-002", p_token: l.token }), { ok: false });
    assert.match((await voterLogin("GH-001", codes["GH-001"])).error, /already been used to sign in/);
    assert.deepEqual(await call(pool, "vs_voter_signout", { p_staff_id: "gh 001", p_token: l.token }), { ok: true });
    // The released session is dead; signing in again works and gives a new one.
    assert.match((await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_token: l.token, p_picks: { [p1]: c.a } })).error, /not valid/);
    const l2 = await voterLogin("GH-001", codes["GH-001"]);
    assert.equal(l2.ok, true);
    assert.equal((await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_token: l2.token, p_picks: { [p1]: c.a } })).ok, true);
    // After voting, signing out changes nothing.
    assert.deepEqual(await call(pool, "vs_voter_signout", { p_staff_id: "GH-001", p_token: l2.token }), { ok: false });
    assert.match((await voterLogin("GH-001", codes["GH-001"])).error, /already been used/);
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.ok(st.log.some((x) => x.ev === "out" && x.staff_id === "GH-001"));
  });

  test("ballot sessions are stored hashed, expire, and forged tokens are refused", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    const l = await voterLogin("GH-001", codes["GH-001"]);
    const row = await one("select session_hash from voting.voters where staff_id='GH-001'");
    assert.notEqual(row.session_hash, l.token);
    assert.match((await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_token: "a".repeat(64), p_picks: { [p1]: c.a } })).error, /not valid/);
    assert.match((await call(pool, "vs_cast_vote", { p_staff_id: "GH-002", p_token: l.token, p_picks: { [p1]: c.a } })).error, /not valid/);
    await pool.query("update voting.voters set session_expires = now() - interval '1 second' where staff_id='GH-001'");
    assert.match((await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_token: l.token, p_picks: { [p1]: c.a } })).error, /expired/);
  });

  test("public state never exposes codes, voters, ballots or the log", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    await vote("GH-001", codes["GH-001"], { [p1]: c.a });
    const pub = await call(pool, "vs_public_state");
    const s = JSON.stringify(pub);
    for (const bad of ["Staff 1", "GH-001", codes["GH-001"], "receipt", "ballots", "\"log\""]) assert.ok(!s.includes(bad), bad);
    await call(pool, "vs_admin_set_results_public", { p_token: tok, p_public: false });
    assert.equal((await call(pool, "vs_public_state")).tally, undefined);
  });

  test("receipts: random, unique, verifiable by anyone, revealing only that a ballot exists", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    const r1 = await vote("GH-001", codes["GH-001"], { [p1]: c.a });
    const r2 = await vote("GH-002", codes["GH-002"], { [p1]: c.a });
    assert.match(r1.receipt, /^[0-9A-F]{10}$/);
    assert.notEqual(r1.receipt, r2.receipt);
    const ok = await call(pool, "vs_verify_receipt", { p_receipt: `${r1.receipt.slice(0, 5)}-${r1.receipt.slice(5).toLowerCase()}` });
    assert.equal(ok.found, true);
    assert.deepEqual(Object.keys(ok).sort(), ["cast_at", "found"]);
    assert.deepEqual(await call(pool, "vs_verify_receipt", { p_receipt: "00000-00000" }), { found: false });
    assert.deepEqual(await call(pool, "vs_verify_receipt", { p_receipt: "' or 1=1 --" }), { found: false });
    assert.deepEqual(await call(pool, "vs_verify_receipt", { p_receipt: r1.receipt.slice(0, 8) }), { found: false });
  });

  test("photos must be real image data URLs", async () => {
    const tok = await login(); const { p1 } = await setup(tok);
    for (const bad of ["javascript:alert(1)", "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,AAA\"onerror=x"]) {
      await rejects(call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: p1, p_name: "Bad", p_photo: bad }), /JPEG, PNG or WebP/);
    }
  });

  test("hostile text is stored literally, never executed", async () => {
    const tok = await login();
    const name = "'); drop table voting.ballots; -- <script>alert(1)</script>";
    await call(pool, "vs_admin_add_position", { p_token: tok, p_name: name });
    assert.equal((await call(pool, "vs_public_state")).positions[0].name, name);
    await call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "X-1", p_name: name, p_code: null });
    await pool.query("select count(*) from voting.ballots");
  });
});

describe("functional: register", () => {
  test("add a single voter: generated or own code, duplicates and bad input refused", async () => {
    const tok = await login();
    const code = await call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "GH-100", p_name: "Ama", p_code: null });
    assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.equal(await call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "GH-101", p_name: "Kofi", p_code: " ab 12x " }), "AB12X");
    await rejects(call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "gh 100", p_name: "Dup", p_code: null }), /already on the register/);
    await rejects(call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "GH-102", p_name: "X", p_code: "ab12x" }), /already has that code/);
    await rejects(call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "GH-103", p_name: "X", p_code: "ab" }), /4 to 20/);
    await rejects(call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "GH-104", p_name: "X", p_code: "ab<12" }), /4 to 20/);
    await rejects(call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "<b>", p_name: "X", p_code: null }), /Staff IDs/);
    await rejects(call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "GH-105", p_name: " ", p_code: null }), /full name/);
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.ok(st.log.some((l) => l.ev === "add" && l.staff_id === "GH-100"));
  });

  test("staff IDs match ignoring case, spaces and slashes", async () => {
    const tok = await login();
    await call(pool, "vs_admin_add_voter", { p_token: tok, p_staff_id: "GH-001", p_name: "Ama", p_code: "CODE01" });
    await call(pool, "vs_admin_add_position", { p_token: tok, p_name: "Chair" });
    await open(tok);
    const r = await voterLogin(" gh 001 ", "code01");
    assert.deepEqual([r.ok, r.staff_id, r.name], [true, "GH-001", "Ama"]);
    assert.equal((await voterLogin("GH/001", "CODE01")).ok, false); // already used to sign in
  });

  test("import: adds, updates, skips voted voters, bad rows and repeated codes", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok, 2); await open(tok);
    await vote("GH-001", codes["GH-001"], { [p1]: c.a });
    await voterLogin("GH-002", codes["GH-002"]); // signed in, not voted
    const r = await call(pool, "vs_admin_import_voters", { p_token: tok, p_update: true, p_source: "list.csv", p_rows: [
      { staff_id: "GH-001", name: "Changed", code: "NEWCODE1" },   // already voted: skipped
      { staff_id: "gh 002", name: "Renamed", code: "NEWCODE2" },   // updated, sign-in cleared
      { staff_id: "GH-003", name: "New Person", code: "K7M2QP" },  // added
      { staff_id: "GH-004", name: "No Code", code: "" },           // added without code
      { staff_id: "GH-005", name: "Dup code", code: "K7M2QP" },    // code taken: skipped
      { staff_id: "GH-003", name: "Repeat", code: "ZZZZ" },        // repeated in file: skipped
      { staff_id: "<x>", name: "Bad", code: "" },                  // invalid ID: skipped
      { staff_id: "GH-006", name: "Short", code: "ab" },           // invalid code: skipped
    ] });
    assert.deepEqual(r, { added: 2, updated: 1, skipped: 5 });
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    const by = Object.fromEntries(st.voters.map((v) => [v.staff_id, v]));
    assert.equal(by["GH-001"].name, "Staff 1");
    assert.deepEqual([by["GH-002"].name, by["GH-002"].code, by["GH-002"].claimed], ["Renamed", "NEWCODE2", false]);
    assert.equal(by["GH-003"].code, "K7M2QP");
    assert.equal(by["GH-004"].code, null);
    assert.ok(st.log.some((l) => l.ev === "imp" && /2 added, 1 updated from list\.csv/.test(l.detail)));
    assert.equal((await voterLogin("GH-003", "k7m2qp")).ok, true);
    // Without "update", existing voters are skipped.
    const r2 = await call(pool, "vs_admin_import_voters", { p_token: tok, p_update: false, p_source: "x", p_rows: [{ staff_id: "GH-004", name: "Again", code: "" }] });
    assert.deepEqual(r2, { added: 0, updated: 0, skipped: 1 });
  });

  test("import limits are enforced", async () => {
    const tok = await login();
    await rejects(call(pool, "vs_admin_import_voters", { p_token: tok, p_rows: { a: 1 }, p_update: true, p_source: "x" }), /Invalid voter list/);
    const many = Array.from({ length: 5001 }, (_, i) => ({ staff_id: "S" + i }));
    await rejects(call(pool, "vs_admin_import_voters", { p_token: tok, p_rows: many, p_update: true, p_source: "x" }), /at most 5000/);
  });

  test("the access log stays bounded", async () => {
    await pool.query("insert into voting.access_log (ev, staff_id) select 'no', 'x' from generate_series(1, 5100)");
    await call(pool, "vs_voter_login", { p_staff_id: "nobody", p_code: "AAAA" });
    const r = await one("select count(*)::int n from voting.access_log");
    assert.ok(r.n <= 5001, String(r.n));
  });
});

describe("functional: full election", () => {
  test("setup, vote, tally, vote log and results", async () => {
    const tok = await login();
    const { p1, p2, c, codes } = await setup(tok, 4);
    assert.equal(new Set(Object.values(codes)).size, 4);
    assert.match((await voterLogin("GH-001", codes["GH-001"])).error, /Voting is closed/);
    await open(tok);
    const r1 = await vote("GH-001", codes["GH-001"], { [p1]: c.a, [p2]: c.x });
    assert.equal(r1.ok, true);
    await vote("GH-002", codes["GH-002"], { [p1]: c.a });
    await vote("GH-003", codes["GH-003"], { [p1]: c.b, [p2]: "abstain" });
    const pub = await call(pool, "vs_public_state");
    assert.deepEqual([pub.registered, pub.voted, pub.voting_open], [4, 3, true]);
    assert.deepEqual(pub.tally[p1], { [c.a]: 2, [c.b]: 1 });
    assert.deepEqual(pub.tally[p2], { [c.x]: 1, abstain: 2 });
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.equal(st.timeline.length, 3);
    assert.equal(st.ballots.length, 3);
    const b1 = st.ballots.find((b) => b.staff_id === "GH-001");
    assert.deepEqual([b1.name, b1.receipt, b1.picks[p1], b1.picks[p2]], ["Staff 1", r1.receipt, c.a, c.x]);
    assert.ok(st.log.filter((l) => l.ev === "ok").length === 3);
  });

  test("a voter can only vote once, including under concurrent submissions", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    const l = await voterLogin("GH-001", codes["GH-001"]);
    const args = { p_staff_id: "GH-001", p_token: l.token, p_picks: { [p1]: c.a } };
    const results = await Promise.all(Array.from({ length: 10 }, () => call(pool, "vs_cast_vote", args)));
    assert.equal(results.filter((x) => x.ok).length, 1);
    assert.equal((await one("select count(*)::int n from voting.ballots")).n, 1);
    assert.match((await voterLogin("GH-001", codes["GH-001"])).error, /already been used/);
  });

  test("ballots are validated against the current positions and candidates", async () => {
    const tok = await login(); const { p1, p2, c, codes } = await setup(tok); await open(tok);
    const l = await voterLogin("GH-001", codes["GH-001"]);
    const cast = (picks) => call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_token: l.token, p_picks: picks });
    await rejects(cast({ [p1]: c.x }), /ballot has changed/);
    await rejects(cast({ "not-a-position": c.a }), /ballot has changed/);
    await rejects(cast([c.a]), /Invalid ballot/);
    assert.equal((await cast({ [p1]: c.b, [p2]: c.y })).ok, true);
  });

  test("closing timer: voting stops automatically when it expires", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    await rejects(call(pool, "vs_admin_set_timer", { p_token: tok, p_ends_at: new Date(Date.now() - 1000).toISOString() }), /future/);
    await call(pool, "vs_admin_set_timer", { p_token: tok, p_ends_at: new Date(Date.now() + 3600e3).toISOString() });
    const l = await voterLogin("GH-001", codes["GH-001"]);
    await pool.query("update voting.config set ends_at = now() - interval '1 second'");
    assert.equal((await call(pool, "vs_public_state")).voting_open, false);
    assert.match((await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_token: l.token, p_picks: { [p1]: c.a } })).error, /closed/i);
    assert.match((await voterLogin("GH-002", codes["GH-002"])).error, /closed/i);
  });

  test("positions and candidates are locked while voting is open and once votes exist", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    await rejects(call(pool, "vs_admin_add_position", { p_token: tok, p_name: "New" }), /Close voting/);
    await vote("GH-001", codes["GH-001"], { [p1]: c.a });
    await close(tok);
    await rejects(call(pool, "vs_admin_delete_position", { p_token: tok, p_id: p1 }), /Reset votes/);
    await rejects(call(pool, "vs_admin_delete_voter", { p_token: tok, p_staff_id: "GH-001" }), /already voted/);
    await rejects(call(pool, "vs_admin_reset_signin", { p_token: tok, p_staff_id: "GH-001" }), /already voted/);
  });

  test("reset clears votes, codes and sign-ins, but only while voting is closed", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    await vote("GH-001", codes["GH-001"], { [p1]: c.a });
    await voterLogin("GH-002", codes["GH-002"]);
    await rejects(call(pool, "vs_admin_reset_votes", { p_token: tok }), /Close voting/);
    await close(tok);
    await call(pool, "vs_admin_reset_votes", { p_token: tok });
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.deepEqual([st.voted, st.ballots.length], [0, 0]);
    assert.ok(st.voters.every((v) => v.code === null && !v.has_voted && !v.claimed));
  });

  test("opening voting needs at least one position", async () => {
    await rejects(open(await login()), /at least one position/);
  });
});
