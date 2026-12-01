-- =============================================================================
-- EREPAW Welfare Elections - database schema and API
--
-- Security model
--   * All data lives in the private `voting` schema, which is NOT exposed by
--     the Supabase Data API and is not usable by the anon/authenticated roles.
--   * Every table has RLS enabled with no policies (deny-all) as a second
--     line of defence.
--   * The only way in is the small set of `public.vs_*` functions below.
--     They are SECURITY DEFINER with an empty search_path, validate every
--     input, and check the admin session token or the voter's code.
--   * Admin PIN is stored as a bcrypt hash. Admin sessions are random 256-bit
--     tokens, stored only as SHA-256 hashes, and expire after 8 hours.
--   * Failed admin/voter sign-ins are throttled with temporary lockouts.
--   * Ballots are stored without any link to the voter (secret ballot); the
--     voter row only records that they have voted. One vote per voter is
--     enforced with a row lock inside a single transaction.
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

create schema if not exists voting;
revoke all on schema voting from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on schema voting from anon, authenticated';
  end if;
end $$;

-- ---------------------------------------------------------------- tables ----

create table voting.config (
  id              boolean primary key default true check (id),
  voting_open     boolean not null default false,
  results_public  boolean not null default true,
  ends_at         timestamptz,
  timer_set_at    timestamptz,
  admin_pin_hash  text,
  updated_at      timestamptz not null default now()
);
insert into voting.config (id) values (true);

create table voting.positions (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 120),
  created_at  timestamptz not null default clock_timestamp()
);

create table voting.candidates (
  id           uuid primary key default gen_random_uuid(),
  position_id  uuid not null references voting.positions (id) on delete cascade,
  name         text not null check (char_length(name) between 1 and 120),
  photo        text check (
                 photo is null or (
                   char_length(photo) <= 200000
                   and photo ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$'
                 )
               ),
  created_at   timestamptz not null default clock_timestamp()
);
create index candidates_position_id_idx on voting.candidates (position_id);

create table voting.voters (
  staff_id         text primary key
                     check (staff_id ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$'),
  staff_key        text generated always as (lower(staff_id)) stored unique,
  name             text not null default '' check (char_length(name) <= 120),
  code             text unique check (code is null or code ~ '^[A-HJ-NP-Z2-9]{6}$'),
  has_voted        boolean not null default false,
  failed_attempts  integer not null default 0,
  locked_until     timestamptz,
  created_at       timestamptz not null default clock_timestamp()
);

-- Secret ballot: no voter reference.
create table voting.ballots (
  id       uuid primary key default gen_random_uuid(),
  cast_at  timestamptz not null default now(),
  picks    jsonb not null check (jsonb_typeof(picks) = 'object')
);
create index ballots_cast_at_idx on voting.ballots (cast_at);

create table voting.admin_sessions (
  token_hash  text primary key,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);

create table voting.admin_throttle (
  id               boolean primary key default true check (id),
  failed_attempts  integer not null default 0,
  locked_until     timestamptz
);
insert into voting.admin_throttle (id) values (true);

alter table voting.config          enable row level security;
alter table voting.positions       enable row level security;
alter table voting.candidates      enable row level security;
alter table voting.voters          enable row level security;
alter table voting.ballots         enable row level security;
alter table voting.admin_sessions  enable row level security;
alter table voting.admin_throttle  enable row level security;

revoke all on all tables in schema voting from public;
revoke all on all sequences in schema voting from public;
revoke all on all functions in schema voting from public;
alter default privileges in schema voting revoke all on tables from public;
alter default privileges in schema voting revoke all on functions from public;

-- ------------------------------------------------------- internal helpers ---

create function voting.is_open() returns boolean
language sql stable security definer set search_path = '' as $$
  select c.voting_open and (c.ends_at is null or now() < c.ends_at)
  from voting.config c where c.id
$$;

create function voting.require_admin(p_token text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' or not exists (
    select 1 from voting.admin_sessions s
    where s.token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
      and s.expires_at > now()
  ) then
    raise exception 'Your admin session has expired. Please sign in again.'
      using errcode = '28000';
  end if;
end $$;

create function voting.new_code() returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; -- no 0/O/1/I/L
  b bytea; c text; i int; x int;
begin
  loop
    c := '';
    while char_length(c) < 6 loop
      b := extensions.gen_random_bytes(16);
      for i in 0..15 loop
        x := get_byte(b, i);
        -- Rejection sampling: only bytes < 248 (= 8 * 31) map uniformly.
        if x < 248 and char_length(c) < 6 then
          c := c || substr(alphabet, (x % 31) + 1, 1);
        end if;
      end loop;
    end loop;
    exit when not exists (select 1 from voting.voters v where v.code = c);
  end loop;
  return c;
end $$;

create function voting.tally() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(pos, counts), '{}'::jsonb) from (
    select pos, jsonb_object_agg(pick, n) as counts from (
      select e.key as pos, e.value as pick, count(*) as n
      from voting.ballots b, jsonb_each_text(b.picks) e
      group by e.key, e.value
    ) x group by pos
  ) y
$$;

create function voting.ballot_layout() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'name', p.name,
           'candidates', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'id', c.id, 'name', c.name,
                      'photo_rev', case when c.photo is null then null
                                   else left(md5(c.photo), 12) end)
                    order by c.created_at)
             from voting.candidates c where c.position_id = p.id), '[]'::jsonb))
         order by p.created_at), '[]'::jsonb)
  from voting.positions p
$$;

create function voting.public_config() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'voting_open', voting.is_open(),
    'results_public', c.results_public,
    'ends_at', c.ends_at,
    'timer_set_at', c.timer_set_at,
    'registered', (select count(*) from voting.voters),
    'voted', (select count(*) from voting.voters where has_voted),
    'server_time', now())
  from voting.config c where c.id
$$;

-- ------------------------------------------------------------- public API ---

-- Everything a visitor may see: status, ballot layout, and (if published) tally.
create function public.vs_public_state() returns jsonb
language sql stable security definer set search_path = '' as $$
  select voting.public_config()
      || jsonb_build_object('positions', voting.ballot_layout())
      || case when (select results_public from voting.config where id)
              then jsonb_build_object('tally', voting.tally())
              else '{}'::jsonb end
$$;

-- Candidate photos, fetched separately so the frequent state poll stays small.
create function public.vs_candidate_photos(p_ids uuid[]) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(c.id, c.photo), '{}'::jsonb)
  from voting.candidates c
  where c.id = any (p_ids[1:100]) and c.photo is not null
$$;

-- Shared voter credential check. Records failures and applies lockouts.
-- Returns null on success, otherwise an error message.
create function voting.check_voter(p_staff_id text, p_code text, p_lock boolean)
returns text
language plpgsql security definer set search_path = '' as $$
declare v voting.voters%rowtype;
begin
  if p_staff_id is null or p_code is null
     or char_length(p_staff_id) > 40 or char_length(p_code) > 20 then
    return 'Enter your staff ID and voting code.';
  end if;
  if p_lock then
    select * into v from voting.voters where staff_key = lower(btrim(p_staff_id)) for update;
  else
    select * into v from voting.voters where staff_key = lower(btrim(p_staff_id));
  end if;
  if not found then
    return 'Staff ID or voting code is incorrect.';
  end if;
  if v.locked_until is not null and v.locked_until > now() then
    return 'Too many wrong attempts. Try again in a few minutes or see the election officer.';
  end if;
  if v.code is null or v.code <> upper(btrim(p_code)) then
    update voting.voters set
      failed_attempts = case when failed_attempts + 1 >= 5 then 0 else failed_attempts + 1 end,
      locked_until    = case when failed_attempts + 1 >= 5 then now() + interval '15 minutes' else locked_until end
    where staff_id = v.staff_id;
    return 'Staff ID or voting code is incorrect.';
  end if;
  if v.failed_attempts > 0 or v.locked_until is not null then
    update voting.voters set failed_attempts = 0, locked_until = null where staff_id = v.staff_id;
  end if;
  if v.has_voted then
    return 'This code has already been used. Each person may vote only once.';
  end if;
  return null;
end $$;

create function public.vs_voter_login(p_staff_id text, p_code text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare err text; v voting.voters%rowtype;
begin
  err := voting.check_voter(p_staff_id, p_code, false);
  if err is not null then
    return jsonb_build_object('ok', false, 'error', err);
  end if;
  if not voting.is_open() then
    return jsonb_build_object('ok', false, 'error', 'Voting is closed right now. You can still watch the results.');
  end if;
  select * into v from voting.voters where staff_key = lower(btrim(p_staff_id));
  return jsonb_build_object('ok', true, 'staff_id', v.staff_id, 'name', v.name);
end $$;

create function public.vs_cast_vote(p_staff_id text, p_code text, p_picks jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare err text; v_staff text; clean jsonb := '{}'::jsonb; p record; pick text;
begin
  -- Lock the voter row first so two simultaneous submissions serialise here.
  err := voting.check_voter(p_staff_id, p_code, true);
  if err is not null then
    return jsonb_build_object('ok', false, 'error', err);
  end if;
  if not voting.is_open() then
    return jsonb_build_object('ok', false, 'error', 'Voting has closed.');
  end if;
  if p_picks is null or jsonb_typeof(p_picks) <> 'object' then
    raise exception 'Invalid ballot.' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_object_keys(p_picks) k
             where not exists (select 1 from voting.positions x where x.id::text = k)) then
    raise exception 'The ballot has changed. Please reload and try again.' using errcode = '22023';
  end if;
  for p in select id from voting.positions loop
    pick := p_picks ->> p.id::text;
    if pick is null or pick = 'abstain' then
      pick := 'abstain';
    elsif not exists (select 1 from voting.candidates c
                      where c.id::text = pick and c.position_id = p.id) then
      raise exception 'The ballot has changed. Please reload and try again.' using errcode = '22023';
    end if;
    clean := clean || jsonb_build_object(p.id::text, pick);
  end loop;

  select staff_id into v_staff from voting.voters where staff_key = lower(btrim(p_staff_id));
  update voting.voters set has_voted = true where staff_id = v_staff;
  insert into voting.ballots (picks) values (clean);
  return jsonb_build_object('ok', true);
end $$;

-- -------------------------------------------------------------- admin API ---

create function public.vs_admin_login(p_pin text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare t voting.admin_throttle%rowtype; h text; tok text;
begin
  select * into t from voting.admin_throttle where id for update;
  if t.locked_until is not null and t.locked_until > now() then
    return jsonb_build_object('ok', false,
      'error', 'Too many wrong PINs. Admin sign-in is paused for a few minutes.');
  end if;
  select admin_pin_hash into h from voting.config where id;
  if h is null then
    return jsonb_build_object('ok', false,
      'error', 'No admin PIN has been set up yet. See the README for first-time setup.');
  end if;
  if p_pin is null or char_length(p_pin) > 200
     or extensions.crypt(p_pin, h) <> h then
    update voting.admin_throttle set
      failed_attempts = case when failed_attempts + 1 >= 5 then 0 else failed_attempts + 1 end,
      locked_until    = case when failed_attempts + 1 >= 5 then now() + interval '5 minutes' else locked_until end
    where id;
    return jsonb_build_object('ok', false, 'error', 'Wrong PIN.');
  end if;
  update voting.admin_throttle set failed_attempts = 0, locked_until = null where id;
  delete from voting.admin_sessions where expires_at <= now();
  tok := encode(extensions.gen_random_bytes(32), 'hex');
  insert into voting.admin_sessions (token_hash, expires_at)
  values (encode(extensions.digest(tok, 'sha256'), 'hex'), now() + interval '8 hours');
  return jsonb_build_object('ok', true, 'token', tok);
end $$;

create function public.vs_admin_logout(p_token text) returns void
language sql volatile security definer set search_path = '' as $$
  delete from voting.admin_sessions
  where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex')
$$;

create function public.vs_admin_state(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  return voting.public_config()
    || jsonb_build_object(
      'voting_flag', (select voting_open from voting.config where id),
      'positions', voting.ballot_layout(),
      'tally', voting.tally(),
      'timeline', coalesce((select jsonb_agg(cast_at order by cast_at) from voting.ballots), '[]'::jsonb),
      'voters', coalesce((select jsonb_agg(jsonb_build_object(
          'staff_id', v.staff_id, 'name', v.name, 'code', v.code,
          'has_voted', v.has_voted,
          'locked', v.locked_until is not null and v.locked_until > now())
        order by v.created_at) from voting.voters v), '[]'::jsonb));
end $$;

create function public.vs_admin_set_voting(p_token text, p_open boolean) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  if p_open then
    if not exists (select 1 from voting.positions) then
      raise exception 'Add at least one position before opening voting.' using errcode = '22023';
    end if;
    update voting.config set voting_open = true, updated_at = now(),
      ends_at = case when ends_at > now() then ends_at end,
      timer_set_at = case when ends_at > now() then timer_set_at end
    where id;
  else
    update voting.config set voting_open = false, ends_at = null, timer_set_at = null,
      updated_at = now() where id;
  end if;
end $$;

create function public.vs_admin_set_results_public(p_token text, p_public boolean) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  update voting.config set results_public = coalesce(p_public, false), updated_at = now() where id;
end $$;

create function public.vs_admin_set_timer(p_token text, p_ends_at timestamptz) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  if p_ends_at is not null and p_ends_at <= now() + interval '5 seconds' then
    raise exception 'Pick a time in the future.' using errcode = '22023';
  end if;
  if p_ends_at > now() + interval '90 days' then
    raise exception 'Pick a time within the next 90 days.' using errcode = '22023';
  end if;
  update voting.config set ends_at = p_ends_at,
    timer_set_at = case when p_ends_at is null then null else now() end,
    updated_at = now() where id;
end $$;

create function voting.require_closed() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if voting.is_open() then
    raise exception 'Close voting before changing positions or candidates.' using errcode = '55000';
  end if;
end $$;

create function public.vs_admin_add_position(p_token text, p_name text) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare new_id uuid;
begin
  perform voting.require_admin(p_token);
  perform voting.require_closed();
  if p_name is null or btrim(p_name) = '' or char_length(btrim(p_name)) > 120 then
    raise exception 'Enter a position name (up to 120 characters).' using errcode = '22023';
  end if;
  if (select count(*) from voting.positions) >= 50 then
    raise exception 'A ballot can have at most 50 positions.' using errcode = '22023';
  end if;
  insert into voting.positions (name) values (btrim(p_name)) returning id into new_id;
  return new_id;
end $$;

create function public.vs_admin_delete_position(p_token text, p_id uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  perform voting.require_closed();
  if exists (select 1 from voting.ballots) then
    raise exception 'Votes have been cast. Reset votes before deleting positions.' using errcode = '55000';
  end if;
  delete from voting.positions where id = p_id;
end $$;

create function public.vs_admin_add_candidate(p_token text, p_position_id uuid, p_name text, p_photo text)
returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare new_id uuid;
begin
  perform voting.require_admin(p_token);
  perform voting.require_closed();
  if p_name is null or btrim(p_name) = '' or char_length(btrim(p_name)) > 120 then
    raise exception 'Enter the candidate''s name (up to 120 characters).' using errcode = '22023';
  end if;
  if not exists (select 1 from voting.positions where id = p_position_id) then
    raise exception 'That position no longer exists.' using errcode = '22023';
  end if;
  if exists (select 1 from voting.ballots) then
    raise exception 'Votes have been cast. Reset votes before changing candidates.' using errcode = '55000';
  end if;
  if (select count(*) from voting.candidates where position_id = p_position_id) >= 30 then
    raise exception 'A position can have at most 30 candidates.' using errcode = '22023';
  end if;
  if p_photo is not null and p_photo <> '' and (
       char_length(p_photo) > 200000
       or p_photo !~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$') then
    raise exception 'The photo must be a JPEG, PNG or WebP image under 150 KB.' using errcode = '22023';
  end if;
  insert into voting.candidates (position_id, name, photo)
  values (p_position_id, btrim(p_name), nullif(p_photo, ''))
  returning id into new_id;
  return new_id;
end $$;

create function public.vs_admin_delete_candidate(p_token text, p_id uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  perform voting.require_closed();
  if exists (select 1 from voting.ballots) then
    raise exception 'Votes have been cast. Reset votes before removing candidates.' using errcode = '55000';
  end if;
  delete from voting.candidates where id = p_id;
end $$;

-- p_voters: [{"staff_id": "...", "name": "..."}, ...]
create function public.vs_admin_add_voters(p_token text, p_voters jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare item jsonb; sid text; nm text; added int := 0; skipped int := 0; invalid int := 0;
begin
  perform voting.require_admin(p_token);
  if p_voters is null or jsonb_typeof(p_voters) <> 'array' then
    raise exception 'Invalid voter list.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_voters) > 2000 then
    raise exception 'Add at most 2000 voters at a time.' using errcode = '22023';
  end if;
  for item in select * from jsonb_array_elements(p_voters) loop
    sid := btrim(coalesce(item ->> 'staff_id', ''));
    nm  := left(btrim(coalesce(item ->> 'name', '')), 120);
    if sid !~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$' then
      invalid := invalid + 1;
    elsif exists (select 1 from voting.voters where staff_key = lower(sid)) then
      skipped := skipped + 1;
    else
      insert into voting.voters (staff_id, name) values (sid, nm);
      added := added + 1;
    end if;
  end loop;
  return jsonb_build_object('added', added, 'skipped', skipped, 'invalid', invalid);
end $$;

create function public.vs_admin_delete_voter(p_token text, p_staff_id text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  if exists (select 1 from voting.voters where staff_id = p_staff_id and has_voted) then
    raise exception 'This person has already voted and cannot be removed.' using errcode = '55000';
  end if;
  delete from voting.voters where staff_id = p_staff_id;
end $$;

create function public.vs_admin_generate_code(p_token text, p_staff_id text) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare c text;
begin
  perform voting.require_admin(p_token);
  if not exists (select 1 from voting.voters where staff_id = p_staff_id and not has_voted) then
    raise exception 'Voter not found or has already voted.' using errcode = '22023';
  end if;
  c := voting.new_code();
  update voting.voters set code = c, failed_attempts = 0, locked_until = null
  where staff_id = p_staff_id;
  return c;
end $$;

create function public.vs_admin_generate_missing_codes(p_token text) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare r record; n int := 0;
begin
  perform voting.require_admin(p_token);
  for r in select staff_id from voting.voters where code is null and not has_voted for update loop
    update voting.voters set code = voting.new_code() where staff_id = r.staff_id;
    n := n + 1;
  end loop;
  return n;
end $$;

create function public.vs_admin_change_pin(p_token text, p_current_pin text, p_new_pin text) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare h text;
begin
  perform voting.require_admin(p_token);
  select admin_pin_hash into h from voting.config where id;
  if p_current_pin is null or extensions.crypt(p_current_pin, h) <> h then
    raise exception 'Your current PIN is wrong.' using errcode = '28000';
  end if;
  if p_new_pin is null or char_length(p_new_pin) < 8 or char_length(p_new_pin) > 72 then
    raise exception 'Use a PIN of 8 to 72 characters.' using errcode = '22023';
  end if;
  update voting.config set admin_pin_hash = extensions.crypt(p_new_pin, extensions.gen_salt('bf', 10)),
    updated_at = now() where id;
  -- Sign out every other admin session.
  delete from voting.admin_sessions
  where token_hash <> encode(extensions.digest(p_token, 'sha256'), 'hex');
end $$;

create function public.vs_admin_reset_votes(p_token text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  if voting.is_open() then
    raise exception 'Close voting before resetting votes.' using errcode = '55000';
  end if;
  delete from voting.ballots where true;
  update voting.voters set has_voted = false, code = null, failed_attempts = 0, locked_until = null
  where true;
end $$;

-- For the project owner only (run in the Supabase SQL editor): set or reset the admin PIN.
create function voting.set_admin_pin(p_new_pin text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_new_pin is null or char_length(p_new_pin) < 8 or char_length(p_new_pin) > 72 then
    raise exception 'Use a PIN of 8 to 72 characters.';
  end if;
  update voting.config set admin_pin_hash = extensions.crypt(p_new_pin, extensions.gen_salt('bf', 10)),
    updated_at = now() where id;
  delete from voting.admin_sessions where true;
  update voting.admin_throttle set failed_attempts = 0, locked_until = null where id;
end $$;

-- ------------------------------------------------------------- privileges ---

revoke all on all functions in schema voting from public;
do $$
declare f text;
begin
  for f in
    select p.oid::regprocedure::text from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'vs\_%'
  loop
    execute format('revoke all on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', f);
      execute format('grant execute on function %s to anon, authenticated', f);
    end if;
  end loop;
end $$;
