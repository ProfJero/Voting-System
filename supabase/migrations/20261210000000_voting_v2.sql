-- =============================================================================
-- EREPAW Welfare Elections v2
--   * Codes are used up at sign-in: sign-in returns a short-lived ballot session
--     (stored hashed); the admin can reset a sign-in.
--   * Admin can add single voters and import lists with their own codes
--     (4-20 letters/numbers), with optional update of existing voters.
--   * Access log of sign-ins, refusals, lockouts and admin register changes.
--   * Vote receipts that anyone can verify (shows only that a ballot exists).
--   * Vote log for administrators: ballots are now linked to the voter.
--     NOTE: this means administrators can see how each person voted.
-- =============================================================================

-- ------------------------------------------------------- staff ID matching ---
-- "GH 001", "gh/001" and "GH-001" are the same person.
create function voting.norm_id(p text) returns text
language sql immutable set search_path = '' as $$
  select lower(regexp_replace(btrim(coalesce(p, '')), '[[:space:]/\\]+', '-', 'g'))
$$;

create function voting.norm_code(p text) returns text
language sql immutable set search_path = '' as $$
  select upper(regexp_replace(coalesce(p, ''), '[[:space:]]+', '', 'g'))
$$;

alter table voting.voters drop column staff_key;
alter table voting.voters add column staff_key text generated always as (voting.norm_id(staff_id)) stored;
alter table voting.voters add constraint voters_staff_key_key unique (staff_key);

alter table voting.voters drop constraint voters_code_check;
alter table voting.voters add constraint voters_code_check check (code is null or code ~ '^[A-Z0-9_-]{4,20}$');
alter table voting.voters
  add column claimed_at       timestamptz,
  add column session_hash     text,
  add column session_expires  timestamptz;

-- ------------------------------------------------------- ballots and log ----
alter table voting.ballots
  add column staff_id text references voting.voters (staff_id) on update cascade,
  add column receipt  text;
update voting.ballots set receipt = encode(extensions.gen_random_bytes(5), 'hex') where receipt is null;
alter table voting.ballots alter column receipt set not null;
alter table voting.ballots add constraint ballots_receipt_key unique (receipt);
create index ballots_staff_id_idx on voting.ballots (staff_id);

create table voting.access_log (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  ev        text not null check (ev in ('ok', 'no', 'lock', 'imp', 'add', 'rst')),
  staff_id  text not null default '' check (char_length(staff_id) <= 60),
  detail    text not null default '' check (char_length(detail) <= 200)
);
create index access_log_at_idx on voting.access_log (at desc);
alter table voting.access_log enable row level security;
revoke all on voting.access_log from public;

create function voting.log(p_ev text, p_staff text, p_detail text) returns void
language sql volatile security definer set search_path = '' as $$
  insert into voting.access_log (ev, staff_id, detail)
  values (p_ev, left(coalesce(p_staff, ''), 60), left(coalesce(p_detail, ''), 200));
  -- Keep the log bounded.
  delete from voting.access_log where id < (select max(id) - 5000 from voting.access_log);
$$;

-- ------------------------------------------------------- voter sign-in ------
drop function public.vs_voter_login(text, text);
drop function public.vs_cast_vote(text, text, jsonb);
drop function voting.check_voter(text, text, boolean);

-- Returns null on success, otherwise the message to show the voter.
-- Every outcome is written to the access log; failures count towards a lockout.
create function voting.check_voter(p_staff_id text, p_code text) returns text
language plpgsql security definer set search_path = '' as $$
declare v voting.voters%rowtype; raw text := left(btrim(coalesce(p_staff_id, '')), 60);
begin
  if raw = '' or coalesce(p_code, '') = '' or char_length(p_code) > 40 then
    return 'Enter your staff ID and voting code.';
  end if;
  select * into v from voting.voters where staff_key = voting.norm_id(raw) for update;
  if not found then
    perform voting.log('no', raw, 'Not on the register');
    return 'Staff ID or voting code is incorrect.';
  end if;
  if v.locked_until is not null and v.locked_until > now() then
    perform voting.log('no', v.staff_id, 'Locked out');
    return 'Too many wrong attempts. Try again in a few minutes or see the election officer.';
  end if;
  if v.code is null or v.code <> voting.norm_code(p_code) then
    if v.failed_attempts + 1 >= 5 then
      update voting.voters set failed_attempts = 0, locked_until = now() + interval '15 minutes'
      where staff_id = v.staff_id;
      perform voting.log('lock', v.staff_id, 'Wrong code 5 times: locked for 15 minutes');
      return 'Too many wrong attempts. Try again in a few minutes or see the election officer.';
    end if;
    update voting.voters set failed_attempts = failed_attempts + 1 where staff_id = v.staff_id;
    perform voting.log('no', v.staff_id, 'Wrong code');
    return 'Staff ID or voting code is incorrect.';
  end if;
  update voting.voters set failed_attempts = 0, locked_until = null where staff_id = v.staff_id;
  if v.has_voted then
    perform voting.log('no', v.staff_id, 'Already voted');
    return 'This code has already been used. Each person may vote only once.';
  end if;
  if v.claimed_at is not null then
    perform voting.log('no', v.staff_id, 'Code already used to sign in');
    return 'This code has already been used to sign in. It cannot be used again. Please see the election officer.';
  end if;
  if not voting.is_open() then
    perform voting.log('no', v.staff_id, 'Voting closed');
    return 'Voting is closed right now. You can still watch the results.';
  end if;
  return null;
end $$;

create function public.vs_voter_login(p_staff_id text, p_code text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare err text; v voting.voters%rowtype; tok text;
begin
  err := voting.check_voter(p_staff_id, p_code);
  if err is not null then
    return jsonb_build_object('ok', false, 'error', err);
  end if;
  tok := encode(extensions.gen_random_bytes(32), 'hex');
  update voting.voters set claimed_at = now(),
    session_hash = encode(extensions.digest(tok, 'sha256'), 'hex'),
    session_expires = now() + interval '3 hours'
  where staff_key = voting.norm_id(p_staff_id)
  returning * into v;
  perform voting.log('ok', v.staff_id, '');
  return jsonb_build_object('ok', true, 'staff_id', v.staff_id, 'name', v.name, 'token', tok);
end $$;

create function public.vs_cast_vote(p_staff_id text, p_token text, p_picks jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v voting.voters%rowtype; clean jsonb := '{}'::jsonb; p record; pick text; rc text;
begin
  select * into v from voting.voters where staff_key = voting.norm_id(p_staff_id) for update;
  if not found or p_token is null or p_token !~ '^[0-9a-f]{64}$'
     or v.session_hash is distinct from encode(extensions.digest(p_token, 'sha256'), 'hex') then
    return jsonb_build_object('ok', false, 'error', 'Your ballot session is not valid. Please see the election officer.');
  end if;
  if v.has_voted then
    return jsonb_build_object('ok', false, 'error', 'This code has already been used. Each person may vote only once.');
  end if;
  if v.session_expires < now() then
    return jsonb_build_object('ok', false, 'error', 'Your ballot session has expired. Please ask the election officer to reset your sign-in.');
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
    elsif not exists (select 1 from voting.candidates c where c.id::text = pick and c.position_id = p.id) then
      raise exception 'The ballot has changed. Please reload and try again.' using errcode = '22023';
    end if;
    clean := clean || jsonb_build_object(p.id::text, pick);
  end loop;
  loop
    rc := encode(extensions.gen_random_bytes(5), 'hex');
    exit when not exists (select 1 from voting.ballots where receipt = rc);
  end loop;
  update voting.voters set has_voted = true, session_hash = null, session_expires = null
  where staff_id = v.staff_id;
  insert into voting.ballots (picks, staff_id, receipt) values (clean, v.staff_id, rc);
  return jsonb_build_object('ok', true, 'receipt', upper(rc));
end $$;

-- Anyone can check a receipt. It reveals only that a ballot exists and when.
create function public.vs_verify_receipt(p_receipt text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object('found', true, 'cast_at', b.cast_at) from voting.ballots b
     where b.receipt = lower(regexp_replace(coalesce(p_receipt, ''), '[^0-9A-Fa-f]', '', 'g'))),
    jsonb_build_object('found', false))
$$;

-- ------------------------------------------------------- admin: register ----
drop function public.vs_admin_add_voters(text, jsonb);

create function voting.valid_code(p text) returns boolean
language sql immutable set search_path = '' as $$
  select p ~ '^[A-Z0-9_-]{4,20}$'
$$;

create function public.vs_admin_add_voter(p_token text, p_staff_id text, p_name text, p_code text)
returns text
language plpgsql volatile security definer set search_path = '' as $$
declare sid text := btrim(coalesce(p_staff_id, '')); nm text := btrim(coalesce(p_name, ''));
        c text := nullif(voting.norm_code(p_code), '');
begin
  perform voting.require_admin(p_token);
  if sid !~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$' then
    raise exception 'Staff IDs may use letters, numbers, spaces and . _ / - (up to 40).' using errcode = '22023';
  end if;
  if nm = '' or char_length(nm) > 120 then
    raise exception 'Enter the voter''s full name.' using errcode = '22023';
  end if;
  if exists (select 1 from voting.voters where staff_key = voting.norm_id(sid)) then
    raise exception '% is already on the register.', sid using errcode = '22023';
  end if;
  if c is not null and not voting.valid_code(c) then
    raise exception 'The code must be 4 to 20 letters or numbers.' using errcode = '22023';
  end if;
  if c is not null and exists (select 1 from voting.voters where code = c) then
    raise exception 'Another voter already has that code. Use a different one or leave it blank.' using errcode = '22023';
  end if;
  c := coalesce(c, voting.new_code());
  insert into voting.voters (staff_id, name, code) values (sid, nm, c);
  perform voting.log('add', sid, 'Added manually');
  return c;
end $$;

-- p_rows: [{"staff_id": "...", "name": "...", "code": "..."}]. Rows are checked
-- again here; the browser preview is only a convenience.
create function public.vs_admin_import_voters(p_token text, p_rows jsonb, p_update boolean, p_source text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare r jsonb; sid text; nm text; c text; ex voting.voters%rowtype; seen text[] := '{}';
        added int := 0; updated int := 0; skipped int := 0;
begin
  perform voting.require_admin(p_token);
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'Invalid voter list.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > 5000 then
    raise exception 'Import at most 5000 voters at a time.' using errcode = '22023';
  end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    sid := btrim(coalesce(r ->> 'staff_id', ''));
    nm  := left(btrim(coalesce(r ->> 'name', '')), 120);
    c   := nullif(voting.norm_code(r ->> 'code'), '');
    if sid !~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$' or voting.norm_id(sid) = any (seen)
       or (c is not null and not voting.valid_code(c)) then
      skipped := skipped + 1; continue;
    end if;
    seen := seen || voting.norm_id(sid);
    select * into ex from voting.voters where staff_key = voting.norm_id(sid) for update;
    if found then
      if ex.has_voted or not coalesce(p_update, false) then skipped := skipped + 1; continue; end if;
      if c is not null and exists (select 1 from voting.voters where code = c and staff_id <> ex.staff_id) then
        skipped := skipped + 1; continue;
      end if;
      if (nm = '' or nm = ex.name) and (c is null or c = ex.code) then continue; end if;
      update voting.voters set name = coalesce(nullif(nm, ''), name), code = coalesce(c, code),
        claimed_at = null, session_hash = null, session_expires = null, failed_attempts = 0, locked_until = null
      where staff_id = ex.staff_id;
      updated := updated + 1;
    else
      if c is not null and exists (select 1 from voting.voters where code = c) then
        skipped := skipped + 1; continue;
      end if;
      insert into voting.voters (staff_id, name, code) values (sid, coalesce(nullif(nm, ''), sid), c);
      added := added + 1;
    end if;
  end loop;
  perform voting.log('imp', 'Admin', format('%s added, %s updated from %s', added, updated, left(coalesce(p_source, 'a list'), 80)));
  return jsonb_build_object('added', added, 'updated', updated, 'skipped', skipped);
end $$;

create function public.vs_admin_reset_signin(p_token text, p_staff_id text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  update voting.voters set claimed_at = null, session_hash = null, session_expires = null,
    failed_attempts = 0, locked_until = null
  where staff_id = p_staff_id and not has_voted;
  if not found then
    raise exception 'Voter not found or has already voted.' using errcode = '22023';
  end if;
  perform voting.log('rst', p_staff_id, 'Sign-in reset by admin');
end $$;

-- New codes also clear a previous sign-in.
create or replace function public.vs_admin_generate_code(p_token text, p_staff_id text) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare c text;
begin
  perform voting.require_admin(p_token);
  if not exists (select 1 from voting.voters where staff_id = p_staff_id and not has_voted) then
    raise exception 'Voter not found or has already voted.' using errcode = '22023';
  end if;
  c := voting.new_code();
  update voting.voters set code = c, failed_attempts = 0, locked_until = null,
    claimed_at = null, session_hash = null, session_expires = null
  where staff_id = p_staff_id;
  return c;
end $$;

create or replace function public.vs_admin_reset_votes(p_token text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform voting.require_admin(p_token);
  if voting.is_open() then
    raise exception 'Close voting before resetting votes.' using errcode = '55000';
  end if;
  delete from voting.ballots where true;
  update voting.voters set has_voted = false, code = null, failed_attempts = 0, locked_until = null,
    claimed_at = null, session_hash = null, session_expires = null
  where true;
end $$;

create or replace function public.vs_admin_state(p_token text) returns jsonb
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
          'has_voted', v.has_voted, 'claimed', v.claimed_at is not null,
          'locked', v.locked_until is not null and v.locked_until > now())
        order by v.created_at) from voting.voters v), '[]'::jsonb),
      'ballots', coalesce((select jsonb_agg(jsonb_build_object(
          'cast_at', b.cast_at, 'staff_id', b.staff_id, 'name', v.name,
          'receipt', upper(b.receipt), 'picks', b.picks) order by b.cast_at desc)
        from voting.ballots b left join voting.voters v on v.staff_id = b.staff_id), '[]'::jsonb),
      'log', coalesce((select jsonb_agg(jsonb_build_object('at', l.at, 'ev', l.ev, 'staff_id', l.staff_id, 'detail', l.detail)
        order by l.id desc) from (select * from voting.access_log order by id desc limit 50) l), '[]'::jsonb));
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
