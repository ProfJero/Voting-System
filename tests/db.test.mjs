// Database tests: run the real migration on a local Postgres with Supabase-like
// roles and exercise every function as the public `anon` role.
import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { startDb, call, resetData } from "./support/db.mjs";

let db, pool;
before(() => { db = startDb(54329); pool = db.pool; });
after(async () => { await db.stop(); });
beforeEach(async () => { await resetData(pool); });

const PIN = "test-pin-123";
const login = async () => (await call(pool, "vs_admin_login", { p_pin: PIN })).token;
const rejects = (p, re) => assert.rejects(p, (e) => { assert.match(e.message, re); return true; });

// Build an election: 2 positions, 2 candidates each, n voters with codes.
async function setup(tok, n = 3) {
  const p1 = await call(pool, "vs_admin_add_position", { p_token: tok, p_name: "Chairperson" });
  const p2 = await call(pool, "vs_admin_add_position", { p_token: tok, p_name: "Treasurer" });
  const c = {
    a: await call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: p1, p_name: "Ama Mensah", p_photo: null }),
    b: await call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: p1, p_name: "Kofi Boateng", p_photo: null }),
    x: await call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: p2, p_name: "Esi Owusu", p_photo: null }),
    y: await call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: p2, p_name: "Yaw Asante", p_photo: null }),
  };
  const voters = Array.from({ length: n }, (_, i) => ({ staff_id: `GH-00${i + 1}`, name: `Staff ${i + 1}` }));
  await call(pool, "vs_admin_add_voters", { p_token: tok, p_voters: voters });
  await call(pool, "vs_admin_generate_missing_codes", { p_token: tok });
  const st = await call(pool, "vs_admin_state", { p_token: tok });
  const codes = Object.fromEntries(st.voters.map((v) => [v.staff_id, v.code]));
  return { p1, p2, c, codes };
}
const open = (tok) => call(pool, "vs_admin_set_voting", { p_token: tok, p_open: true });
const close = (tok) => call(pool, "vs_admin_set_voting", { p_token: tok, p_open: false });

describe("security: database access", () => {
  test("anon cannot read any voting table directly", async () => {
    for (const t of ["config", "positions", "candidates", "voters", "ballots", "admin_sessions", "admin_throttle"]) {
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

  test("every table has RLS enabled and every API function is SECURITY DEFINER with empty search_path", async () => {
    const { rows: t } = await pool.query(`select relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='voting' and c.relkind='r' and not c.relrowsecurity`);
    assert.deepEqual(t, []);
    const { rows: f } = await pool.query(`select p.proname, p.prosecdef, p.proconfig from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='public' and p.proname like 'vs\\_%') or n.nspname='voting'`);
    assert.ok(f.length >= 25);
    for (const r of f) {
      assert.equal(r.prosecdef, true, `${r.proname} should be security definer`);
      assert.deepEqual(r.proconfig, ['search_path=""'], `${r.proname} should pin search_path`);
    }
  });

  test("only vs_* functions are executable by anon in the API schema", async () => {
    const { rows } = await pool.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname in ('public','voting') and has_function_privilege('anon', p.oid, 'execute') and p.proname not like 'vs\\_%'`);
    assert.deepEqual(rows, []);
  });

  test("ballots table has no link back to voters (secret ballot)", async () => {
    const { rows } = await pool.query(`select column_name from information_schema.columns where table_schema='voting' and table_name='ballots' order by 1`);
    assert.deepEqual(rows.map((r) => r.column_name), ["cast_at", "id", "picks"]);
  });
});

describe("security: admin authentication", () => {
  test("PIN is stored as a bcrypt hash and session tokens are stored hashed", async () => {
    const tok = await login();
    const { rows: [cfg] } = await pool.query("select admin_pin_hash from voting.config");
    assert.match(cfg.admin_pin_hash, /^\$2[aby]\$10\$/);
    assert.ok(!cfg.admin_pin_hash.includes(PIN));
    assert.match(tok, /^[0-9a-f]{64}$/);
    const { rows } = await pool.query("select token_hash from voting.admin_sessions");
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].token_hash, tok);
  });

  test("wrong PIN is rejected", async () => {
    const r = await call(pool, "vs_admin_login", { p_pin: "nope" });
    assert.deepEqual(r, { ok: false, error: "Wrong PIN." });
  });

  test("admin functions reject missing, malformed, forged and expired tokens", async () => {
    for (const t of [null, "", "abc", "' or 1=1 --", "f".repeat(64)]) {
      await rejects(call(pool, "vs_admin_state", { p_token: t }), /session has expired/);
      await rejects(call(pool, "vs_admin_add_position", { p_token: t, p_name: "X" }), /session has expired/);
      await rejects(call(pool, "vs_admin_reset_votes", { p_token: t }), /session has expired/);
    }
    const tok = await login();
    await pool.query("update voting.admin_sessions set expires_at = now() - interval '1 second'");
    await rejects(call(pool, "vs_admin_state", { p_token: tok }), /session has expired/);
  });

  test("5 wrong PINs lock admin sign-in, even with the right PIN, until the lock expires", async () => {
    for (let i = 0; i < 5; i++) await call(pool, "vs_admin_login", { p_pin: "wrong" + i });
    const r = await call(pool, "vs_admin_login", { p_pin: PIN });
    assert.equal(r.ok, false);
    assert.match(r.error, /paused/);
    await pool.query("update voting.admin_throttle set locked_until = now() - interval '1 second'");
    assert.equal((await call(pool, "vs_admin_login", { p_pin: PIN })).ok, true);
  });

  test("logout invalidates the token", async () => {
    const tok = await login();
    await call(pool, "vs_admin_logout", { p_token: tok });
    await rejects(call(pool, "vs_admin_state", { p_token: tok }), /session has expired/);
  });

  test("changing the PIN needs the current PIN, enforces length, and signs out other sessions", async () => {
    const a = await login(), b = await login();
    await rejects(call(pool, "vs_admin_change_pin", { p_token: a, p_current_pin: "bad", p_new_pin: "new-pin-456" }), /current PIN is wrong/);
    await rejects(call(pool, "vs_admin_change_pin", { p_token: a, p_current_pin: PIN, p_new_pin: "short" }), /8 to 72/);
    await call(pool, "vs_admin_change_pin", { p_token: a, p_current_pin: PIN, p_new_pin: "new-pin-456" });
    await call(pool, "vs_admin_state", { p_token: a });
    await rejects(call(pool, "vs_admin_state", { p_token: b }), /session has expired/);
    assert.equal((await call(pool, "vs_admin_login", { p_pin: PIN })).ok, false);
    assert.equal((await call(pool, "vs_admin_login", { p_pin: "new-pin-456" })).ok, true);
  });

  test("sign-in is refused until a PIN has been set up", async () => {
    await pool.query("update voting.config set admin_pin_hash = null");
    const r = await call(pool, "vs_admin_login", { p_pin: "" });
    assert.equal(r.ok, false);
    assert.match(r.error, /No admin PIN/);
  });
});

describe("security: voters", () => {
  test("unknown staff ID and wrong code give the same message (no account enumeration)", async () => {
    const tok = await login(); const { codes } = await setup(tok); await open(tok);
    const a = await call(pool, "vs_voter_login", { p_staff_id: "NOPE-1", p_code: "AAAAAA" });
    const b = await call(pool, "vs_voter_login", { p_staff_id: "GH-001", p_code: codes["GH-002"] });
    assert.deepEqual(a, b);
    assert.equal(a.ok, false);
  });

  test("5 wrong codes lock a voter, even with the right code; admin re-issue unlocks", async () => {
    const tok = await login(); const { codes } = await setup(tok); await open(tok);
    for (let i = 0; i < 5; i++) await call(pool, "vs_voter_login", { p_staff_id: "GH-001", p_code: "ZZZZZ" + i });
    const r = await call(pool, "vs_voter_login", { p_staff_id: "GH-001", p_code: codes["GH-001"] });
    assert.match(r.error, /Too many wrong attempts/);
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.equal(st.voters.find((v) => v.staff_id === "GH-001").locked, true);
    const code = await call(pool, "vs_admin_generate_code", { p_token: tok, p_staff_id: "GH-001" });
    assert.equal((await call(pool, "vs_voter_login", { p_staff_id: "GH-001", p_code: code })).ok, true);
  });

  test("public state never exposes codes or voter names, and hides the tally when results are hidden", async () => {
    const tok = await login(); await setup(tok);
    const pub = JSON.stringify(await call(pool, "vs_public_state"));
    assert.ok(!pub.includes("Staff 1") && !pub.includes("GH-001"));
    assert.ok(!pub.includes("code"));
    await call(pool, "vs_admin_set_results_public", { p_token: tok, p_public: false });
    const hidden = await call(pool, "vs_public_state");
    assert.equal(hidden.tally, undefined);
    assert.equal(hidden.results_public, false);
  });

  test("photos must be real image data URLs", async () => {
    const tok = await login(); const { p1 } = await setup(tok);
    for (const bad of ["javascript:alert(1)", "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,AAA\"onerror=x", "x".repeat(10)]) {
      await rejects(call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: p1, p_name: "Bad", p_photo: bad }), /JPEG, PNG or WebP/);
    }
    const ok = await call(pool, "vs_admin_add_candidate", { p_token: tok, p_position_id: p1, p_name: "Good", p_photo: "data:image/jpeg;base64,/9j/4AAQ" });
    const photos = await call(pool, "vs_candidate_photos", { p_ids: [ok] });
    assert.equal(photos[ok], "data:image/jpeg;base64,/9j/4AAQ");
  });

  test("hostile text is stored literally, never executed", async () => {
    const tok = await login();
    const name = "'); drop table voting.ballots; -- <script>alert(1)</script>";
    await call(pool, "vs_admin_add_position", { p_token: tok, p_name: name });
    const st = await call(pool, "vs_public_state");
    assert.equal(st.positions[0].name, name);
    await pool.query("select count(*) from voting.ballots");
  });

  test("staff IDs with unsafe characters are rejected", async () => {
    const tok = await login();
    const r = await call(pool, "vs_admin_add_voters", { p_token: tok, p_voters: [
      { staff_id: "<b>x", name: "a" }, { staff_id: "a'b", name: "b" }, { staff_id: "", name: "c" }, { staff_id: "OK-1", name: "d" }] });
    assert.deepEqual(r, { added: 1, skipped: 0, invalid: 3 });
  });
});

describe("functional: full election", () => {
  test("setup, vote, tally, and results", async () => {
    const tok = await login();
    const { p1, p2, c, codes } = await setup(tok, 4);
    for (const code of Object.values(codes)) assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.equal(new Set(Object.values(codes)).size, 4);

    // Closed: no voting.
    let r = await call(pool, "vs_voter_login", { p_staff_id: "GH-001", p_code: codes["GH-001"] });
    assert.match(r.error, /Voting is closed/);

    await open(tok);
    // Case-insensitive staff ID and code, whitespace trimmed.
    r = await call(pool, "vs_voter_login", { p_staff_id: " gh-001 ", p_code: codes["GH-001"].toLowerCase() });
    assert.deepEqual(r, { ok: true, staff_id: "GH-001", name: "Staff 1" });

    assert.deepEqual(await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_code: codes["GH-001"], p_picks: { [p1]: c.a, [p2]: c.x } }), { ok: true });
    assert.deepEqual(await call(pool, "vs_cast_vote", { p_staff_id: "GH-002", p_code: codes["GH-002"], p_picks: { [p1]: c.a } }), { ok: true });
    assert.deepEqual(await call(pool, "vs_cast_vote", { p_staff_id: "GH-003", p_code: codes["GH-003"], p_picks: { [p1]: c.b, [p2]: "abstain" } }), { ok: true });

    const pub = await call(pool, "vs_public_state");
    assert.equal(pub.registered, 4);
    assert.equal(pub.voted, 3);
    assert.equal(pub.voting_open, true);
    assert.deepEqual(pub.tally[p1], { [c.a]: 2, [c.b]: 1 });
    assert.deepEqual(pub.tally[p2], { [c.x]: 1, abstain: 2 });

    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.equal(st.timeline.length, 3);
    assert.deepEqual(st.voters.map((v) => v.has_voted), [true, true, true, false]);
  });

  test("a voter can only vote once, including under concurrent submissions", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    const args = { p_staff_id: "GH-001", p_code: codes["GH-001"], p_picks: { [p1]: c.a } };
    const results = await Promise.all(Array.from({ length: 10 }, () => call(pool, "vs_cast_vote", args)));
    assert.equal(results.filter((x) => x.ok).length, 1);
    for (const x of results.filter((x) => !x.ok)) assert.match(x.error, /already been used/);
    const { rows } = await pool.query("select count(*)::int n from voting.ballots");
    assert.equal(rows[0].n, 1);
    assert.match((await call(pool, "vs_voter_login", { p_staff_id: "GH-001", p_code: codes["GH-001"] })).error, /already been used/);
  });

  test("ballots are validated against the current positions and candidates", async () => {
    const tok = await login(); const { p1, p2, c, codes } = await setup(tok); await open(tok);
    const cast = (picks) => call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_code: codes["GH-001"], p_picks: picks });
    await rejects(cast({ [p1]: c.x }), /ballot has changed/);              // candidate from another position
    await rejects(cast({ [p1]: "00000000-0000-0000-0000-000000000000" }), /ballot has changed/);
    await rejects(cast({ "not-a-position": c.a }), /ballot has changed/);
    await rejects(cast([c.a]), /Invalid ballot/);
    // Failed attempts must not burn the code.
    assert.deepEqual(await cast({ [p1]: c.b, [p2]: c.y }), { ok: true });
  });

  test("wrong code cannot cast a vote", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    const r = await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_code: codes["GH-002"], p_picks: { [p1]: c.a } });
    assert.equal(r.ok, false);
    const { rows } = await pool.query("select count(*)::int n from voting.ballots");
    assert.equal(rows[0].n, 0);
  });

  test("closing timer: past times rejected, and voting stops automatically when it expires", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    await rejects(call(pool, "vs_admin_set_timer", { p_token: tok, p_ends_at: new Date(Date.now() - 1000).toISOString() }), /future/);
    await rejects(call(pool, "vs_admin_set_timer", { p_token: tok, p_ends_at: new Date(Date.now() + 100 * 86400e3).toISOString() }), /90 days/);
    const end = new Date(Date.now() + 3600e3).toISOString();
    await call(pool, "vs_admin_set_timer", { p_token: tok, p_ends_at: end });
    let pub = await call(pool, "vs_public_state");
    assert.equal(new Date(pub.ends_at).toISOString(), end);
    assert.equal(pub.voting_open, true);
    await pool.query("update voting.config set ends_at = now() - interval '1 second'");
    pub = await call(pool, "vs_public_state");
    assert.equal(pub.voting_open, false);
    const r = await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_code: codes["GH-001"], p_picks: { [p1]: c.a } });
    assert.match(r.error, /closed/i);
    // Re-opening clears an expired timer.
    await open(tok);
    pub = await call(pool, "vs_public_state");
    assert.equal(pub.voting_open, true);
    assert.equal(pub.ends_at, null);
  });

  test("positions and candidates are locked while voting is open and once votes exist", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    await rejects(call(pool, "vs_admin_add_position", { p_token: tok, p_name: "New" }), /Close voting/);
    await rejects(call(pool, "vs_admin_delete_candidate", { p_token: tok, p_id: c.a }), /Close voting/);
    await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_code: codes["GH-001"], p_picks: { [p1]: c.a } });
    await close(tok);
    await rejects(call(pool, "vs_admin_delete_position", { p_token: tok, p_id: p1 }), /Reset votes/);
    await rejects(call(pool, "vs_admin_delete_candidate", { p_token: tok, p_id: c.a }), /Reset votes/);
    await rejects(call(pool, "vs_admin_delete_voter", { p_token: tok, p_staff_id: "GH-001" }), /already voted/);
  });

  test("opening voting needs at least one position", async () => {
    const tok = await login();
    await rejects(open(tok), /at least one position/);
  });

  test("reset clears votes and codes, but only while voting is closed", async () => {
    const tok = await login(); const { p1, c, codes } = await setup(tok); await open(tok);
    await call(pool, "vs_cast_vote", { p_staff_id: "GH-001", p_code: codes["GH-001"], p_picks: { [p1]: c.a } });
    await rejects(call(pool, "vs_admin_reset_votes", { p_token: tok }), /Close voting/);
    await close(tok);
    await call(pool, "vs_admin_reset_votes", { p_token: tok });
    const st = await call(pool, "vs_admin_state", { p_token: tok });
    assert.equal(st.voted, 0);
    assert.deepEqual(st.tally, {});
    assert.ok(st.voters.every((v) => v.code === null && !v.has_voted));
  });

  test("adding voters skips duplicates case-insensitively", async () => {
    const tok = await login();
    await call(pool, "vs_admin_add_voters", { p_token: tok, p_voters: [{ staff_id: "GH-1", name: "A" }] });
    const r = await call(pool, "vs_admin_add_voters", { p_token: tok, p_voters: [{ staff_id: "gh-1", name: "A" }, { staff_id: "GH-2", name: "B, Jr" }] });
    assert.deepEqual(r, { added: 1, skipped: 1, invalid: 0 });
  });

  test("deleting a position removes its candidates", async () => {
    const tok = await login(); const { p1 } = await setup(tok);
    await call(pool, "vs_admin_delete_position", { p_token: tok, p_id: p1 });
    const st = await call(pool, "vs_public_state");
    assert.equal(st.positions.length, 1);
    const { rows } = await pool.query("select count(*)::int n from voting.candidates");
    assert.equal(rows[0].n, 2);
  });

  test("input limits are enforced", async () => {
    const tok = await login();
    await rejects(call(pool, "vs_admin_add_position", { p_token: tok, p_name: "x".repeat(121) }), /120/);
    await rejects(call(pool, "vs_admin_add_position", { p_token: tok, p_name: "   " }), /position name/);
    await rejects(call(pool, "vs_admin_add_voters", { p_token: tok, p_voters: { a: 1 } }), /Invalid voter list/);
    const many = Array.from({ length: 2001 }, (_, i) => ({ staff_id: "S" + i }));
    await rejects(call(pool, "vs_admin_add_voters", { p_token: tok, p_voters: many }), /at most 2000/);
  });
});
