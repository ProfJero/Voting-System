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
- **Voter codes** are 6 characters from a 31-letter alphabet with no look-alike characters (about 887 million combinations). Five wrong codes lock that staff ID for 15 minutes; issuing a new code unlocks it. Unknown IDs and wrong codes get the same message, so IDs cannot be probed.
- **One vote per voter** is enforced inside one database transaction with a row lock. Concurrent double submissions are tested.
- **Secret ballot:** ballots are stored with no link to the voter. The voter record only says *that* they voted.
- **Integrity:** ballots are validated against the current positions/candidates; positions and candidates are locked while voting is open and once votes exist; the closing timer is enforced by the server clock.
- **Web:** strict Content-Security-Policy (`script-src 'self'`, `connect-src 'self'`, `frame-ancestors 'none'`), HSTS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; cross-site POSTs refused; per-IP rate limits; internal database errors are never shown to users; CSV exports neutralise spreadsheet formulas.

## First-time setup and PIN recovery

The admin PIN is set (or reset) by the project owner in the Supabase SQL editor:

```sql
select voting.set_admin_pin('your-new-pin-8-chars-or-more');
```

This also signs out all admin sessions and clears any lockout.

## Running an election

1. Admin → **Positions**: add positions. **Candidates**: add candidates (photo optional).
2. **Voters**: paste `Staff ID, Full name` lines, then **Generate missing codes**, then **Print slips** or **Copy list**.
3. **Overview**: **Open voting** and optionally set a closing timer.
4. Voters sign in with staff ID + code on any phone or computer and submit their ballot.
5. **Close voting**, then **Results** → publish, download CSV or print / save as PDF.
6. **Settings → Reset all votes and codes** clears everything for a new round (voting must be closed).

## Development

```bash
npm install
```

```bash
npm test
```

`npm test` starts a throwaway local Postgres (with Supabase-like roles), applies the migration, and runs:

- `tests/db.test.mjs`: permissions, lockouts, hashing, secret ballot, full election flow, concurrency, timer
- `tests/worker.test.mjs`: allowlist, request validation, error hiding, rate limits, headers, CSP
- `tests/e2e.test.mjs`: real browser through the real Worker: admin and voter journeys, XSS, CSP violations, and layout checks at 320, 375, 412, 768, 1024, 1366 and 1920 px wide (screenshots in `test-results/screens/`)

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
