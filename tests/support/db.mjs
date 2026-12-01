// Test helpers: a throwaway local Postgres with Supabase-like roles, plus a
// call() helper that runs functions exactly like PostgREST does (as `anon`).
import { execFileSync } from "node:child_process";
import { mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

const root = new URL("../..", import.meta.url).pathname;

export function startDb(port) {
  const dir = mkdtempSync(join(tmpdir(), "vs-pg-"));
  chmodSync(dir, 0o755);
  const data = join(dir, "data");
  const url = execFileSync(join(root, "scripts/local-db.sh"), [data], {
    env: { ...process.env, PGPORT: String(port) },
    encoding: "utf8",
  }).trim().split("\n").pop();
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  const stop = async () => {
    await pool.end();
    const bin = execFileSync("bash", ["-c", "ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1"], { encoding: "utf8" }).trim();
    const cmd = [`${bin}/pg_ctl`, "-D", data, "-m", "immediate", "stop"];
    const full = process.getuid?.() === 0 ? ["runuser", "-u", "postgres", "--", ...cmd] : cmd;
    execFileSync(full[0], full.slice(1), { stdio: "ignore" });
  };
  return { pool, url, stop };
}

// Run public.<fn>(named args) as the given role, the way PostgREST does.
export async function call(pool, fn, args = {}, role = "anon") {
  if (!/^[a-z_]+$/.test(fn) || !/^[a-z_]+$/.test(role)) throw new Error("bad identifier");
  const keys = Object.keys(args);
  for (const k of keys) if (!/^p_[a-z_]+$/.test(k)) throw new Error("bad arg " + k);
  const vals = keys.map((k) => {
    const v = args[k];
    // Like PostgREST: objects/arrays go in as JSON, except real Postgres array params (p_ids uuid[]).
    if (Array.isArray(v) && k.endsWith("_ids")) return v;
    return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
  });
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`;
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${role}`);
    const { rows } = await c.query(sql, vals);
    await c.query("commit");
    return rows[0].r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function resetData(pool) {
  await pool.query(`
    delete from voting.ballots; delete from voting.voters; delete from voting.candidates;
    delete from voting.positions; delete from voting.admin_sessions;
    update voting.admin_throttle set failed_attempts = 0, locked_until = null;
    update voting.config set voting_open = false, results_public = true, ends_at = null, timer_set_at = null;
  `);
  await pool.query("select voting.set_admin_pin('test-pin-123')");
}
