-- =============================================================================
-- EREPAW Welfare Elections: voter sign-out releases an unused code.
-- A voter who signs in and then signs out without voting gets their code back,
-- so they can sign in again later. Only the holder of the live ballot session
-- can do this (the session token is checked), and it is written to the log.
-- =============================================================================

alter table voting.access_log drop constraint access_log_ev_check;
alter table voting.access_log add constraint access_log_ev_check
  check (ev in ('ok', 'out', 'no', 'lock', 'imp', 'add', 'rst'));

create function public.vs_voter_signout(p_staff_id text, p_token text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v voting.voters%rowtype;
begin
  select * into v from voting.voters where staff_key = voting.norm_id(p_staff_id) for update;
  if not found or p_token is null or p_token !~ '^[0-9a-f]{64}$' or v.has_voted
     or v.session_hash is distinct from encode(extensions.digest(p_token, 'sha256'), 'hex') then
    return jsonb_build_object('ok', false);
  end if;
  update voting.voters set claimed_at = null, session_hash = null, session_expires = null
  where staff_id = v.staff_id;
  perform voting.log('out', v.staff_id, 'Signed out without voting, code released');
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.vs_voter_signout(text, text) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.vs_voter_signout(text, text) from anon, authenticated;
    grant execute on function public.vs_voter_signout(text, text) to anon, authenticated;
  end if;
end $$;
