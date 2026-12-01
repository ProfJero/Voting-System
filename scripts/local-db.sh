#!/usr/bin/env bash
# Starts a throwaway local Postgres that mimics Supabase's roles, then applies
# the migrations. Used by the test suites. Usage: scripts/local-db.sh [datadir]
set -euo pipefail
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
DATA="${1:-${TMPDIR:-/tmp}/vs-pgdata}"
PORT="${PGPORT:-54329}"
RUNAS=()
if [ "$(id -u)" = "0" ]; then RUNAS=(runuser -u postgres --); fi
if [ -f "$DATA/postmaster.pid" ]; then "${RUNAS[@]}" "$PGBIN/pg_ctl" -D "$DATA" -m fast stop >/dev/null || true; fi
rm -rf "$DATA"; mkdir -p "$DATA"; [ "$(id -u)" = "0" ] && chown postgres "$DATA"
"${RUNAS[@]}" "$PGBIN/initdb" -D "$DATA" -U postgres -A trust >/dev/null
"${RUNAS[@]}" "$PGBIN/pg_ctl" -D "$DATA" -o "-p $PORT -k $DATA -c listen_addresses=127.0.0.1" -l "$DATA/log" -w start >/dev/null
PSQL=(psql -h 127.0.0.1 -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -q)
"${PSQL[@]}" -d postgres -c "create database voting_test"
"${PSQL[@]}" -d voting_test <<'SQL'
create role anon nologin; create role authenticated nologin; create role service_role nologin;
create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
create schema extensions;
grant usage on schema public, extensions to anon, authenticated, service_role;
-- Mirror Supabase's broad default grants in public so the tests prove our explicit revokes work.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
SQL
for f in "$(dirname "$0")"/../supabase/migrations/*.sql; do "${PSQL[@]}" -d voting_test -f "$f"; done
"${PSQL[@]}" -d voting_test -c "select voting.set_admin_pin('test-pin-123')"
echo "postgres://postgres@127.0.0.1:$PORT/voting_test"
