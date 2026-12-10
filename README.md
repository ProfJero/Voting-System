# EREPAW Welfare Elections

Staff voting system with one-time voting codes, a live results board and an admin console.

**Live:** https://erepaw-voting.diamondj04102026.workers.dev

## Architecture

```
Browser ──► Cloudflare Worker (erepaw-voting) ──► Supabase Postgres (project "Voting System")
            • serves public/ (HTML, CSS, JS, logo)     • private `voting` schema (not exposed by the API)
            • proxies an allowlist of RPC functions    • all rules enforced in SECURITY DEFINER functions
            • rate limits, CSP and security headers    • RLS on every table, deny-all
```

| Path | What it is |
| --- | --- |
| `public/` | The app (no build step; `app.js` is plain JS, no inline handlers so CSP can block inline script) |
| `worker/src/index.js` | Cloudflare Worker: static files, `/api/rpc/<fn>` proxy, headers, rate limits |
| `supabase/migrations/` | Database schema, functions and privileges |
| `scripts/build.mjs` | Inlines `public/` into `worker/src/assets.js` |
| `tests/` | Database, Worker, end-to-end browser tests; `tests/live/` smoke test for a deployment |

## Security model

- **Admin PIN** is stored only as a bcrypt hash. Sign-in returns a random 256-bit session token (stored hashed, expires after 8 hours). Five wrong PINs pause admin sign-in for 5 minutes. Changing the PIN requires the current PIN and signs out other sessions.
- **Voter codes** are generated as 6 characters with no look-alike letters (about 887 million combinations), or imported/typed by the admin (4 to 20 letters or numbers). Five wrong codes lock that staff ID for 15 minutes; a new code unlocks it. Unknown IDs and wrong codes get the same message, so IDs cannot be probed. Staff IDs match ignoring case, spaces and slashes ("GH 001" = "gh/001" = "GH-001").
- **Codes are used up at sign-in.** Signing in opens a 3-hour ballot session (token stored hashed). Signing in again with the same code is refused until the admin presses **Reset sign-in**, so a code that leaks after use is worthless.
- **One vote per voter** is enforced inside one database transaction with a row lock. Concurrent double submissions are tested.
- **Vote log (important):** ballots are linked to the voter so administrators can see each person's choices on the **Vote log** page, as the v2 design requires. This means the ballot is **not secret from administrators**. Voters and the public never see it. If you need a secret ballot, remove the vote log (`staff_id` on `voting.ballots`).
- **Receipts:** every voter gets a random 10-character receipt. Anyone can check a receipt on the results page; it only confirms that a ballot exists and when it was cast.
- **Access log:** sign-ins, refusals (with the reason), lockouts, imports, manual additions and sign-in resets are recorded and shown to admins (latest 5000 kept).
- **Integrity:** ballots are validated against the current positions/candidates; positions and candidates are locked while voting is open and once votes exist; the closing timer is enforced by the server clock.
- **Web:** strict Content-Security-Policy (`script-src 'self'` plus only the pinned SheetJS file used for Excel import, `connect-src 'self'`, `frame-ancestors 'none'`), HSTS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; cross-site POSTs refused; per-IP rate limits; internal database errors are never shown to users; CSV exports neutralise spreadsheet formulas.

## First-time setup and PIN recovery

The admin PIN is set (or reset) by the project owner in the Supabase SQL editor:

```sql
select voting.set_admin_pin('your-new-pin-8-chars-or-more');
```

This also signs out all admin sessions and clears any lockout.

## Running an election

1. Admin → **Positions**: add positions. **Candidates**: add candidates (photo optional).
2. **Voters**: add people one at a time, or import a CSV/TXT/Excel list with Staff ID, Full name and (optionally) Code. Preview, then import. **Generate missing codes**, then **Print slips**, **Copy list** or **Export register**.
3. **Overview**: **Open voting** and optionally set a closing timer.
4. Voters sign in with staff ID + code on any phone or computer and submit their ballot.
5. If a voter's phone dies after signing in, use **Reset sign-in** on the Voters page. **Recent access activity** shows every sign-in and refusal.
6. **Close voting**, then **Results** → publish, download CSV or print / save as PDF. **Vote log** lists each ballot (admins only).
7. **Settings → Reset all votes and codes** clears everything for a new round (voting must be closed).

## Development

```bash
npm install
```

```bash
npm test
```

`npm test` starts a throwaway local Postgres (with Supabase-like roles), applies the migration, and runs:

- `tests/db.test.mjs`: permissions, lockouts, hashing, sign-in sessions, import, receipts, access log, full election flow, concurrency, timer
- `tests/worker.test.mjs`: allowlist, request validation, error hiding, rate limits, headers, CSP
- `tests/e2e.test.mjs`: real browser through the real Worker: admin and voter journeys (import, reset sign-in, receipts, vote log, dark mode), XSS, CSP violations, and layout checks at 320, 375, 412, 768, 1024, 1366, 1440x900 and 1920 px (screenshots in `test-results/screens/`)

```bash
npm run dev
```

runs the full stack locally at http://127.0.0.1:8787 (admin PIN `test-pin-123`).

Smoke-test a deployment (read-only; never changes election data):

```bash
LIVE_URL=https://erepaw-voting.diamondj04102026.workers.dev ADMIN_PIN=... npm run smoke
```

## Deploying

Database changes: add a new file under `supabase/migrations/` and apply it to the Supabase project.

Worker (needs a Cloudflare API token with Workers edit permission):

```bash
npx wrangler secret put SUPABASE_KEY
```

```bash
npm run deploy
```

`SUPABASE_KEY` is the project's **publishable** key (`sb_publishable_...`). The service-role key is never needed and must never be used here.
