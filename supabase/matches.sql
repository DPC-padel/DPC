-- ============================================================
--  DPC matches — every match ever, in Supabase. Run once in Supabase → SQL editor
--  (after lockdown.sql, which creates admin_secret). Safe to run again.
--
--  One row per player per match, the same columns as BP_match / FS_match / NP_match.
--  The sheet keeps only the last 30 days (copied from here by the Ratings API) plus
--  an Archive tab of older totals; `score` is the sheet's own Score for that row,
--  written back by the sync so archived totals never need the formula again.
--
--  Nobody reads or writes the table directly from the website:
--    admin_add_matches(pw, rows)        → the founder page adds a result
--    admin_delete_match(pw, venue, id)  → removes a result (kept, marked deleted)
--    admin_next_match_id(pw, venue, type) → next free ID, e.g. BPAM031
--    admin_recent_matches(pw, days)     → recent results for the founder page
--    admin_players(pw)                  → names + phones for the player picker
--  The Ratings API (service_role key) reads and updates it for the sheet sync.
-- ============================================================

create table if not exists public.matches (
  id             bigserial primary key,
  match_id       text not null,                       -- BPAM031, FSTM006, NPPM002 …
  venue          text not null check (venue in ('BP', 'FS', 'NP')),
  date           date,
  type           text not null check (type in ('Americano', 'Tournament', 'Personal')),
  stage          text,                                -- tournaments: Group / Semi / Final
  player_name    text not null,
  phone          text,                                -- 10 digits
  partner        text,
  opp1           text,
  opp2           text,
  scores         text,                                -- Americano: 18,13,21,… | others: games won
  points_for     numeric,
  points_against numeric,
  rank           text,                                -- Americano finish, "NS" = no-show
  result         text,                                -- W / L / D (from the sheet)
  score          numeric,                             -- the sheet's Score column, written back
  notes          text,
  source         text not null default 'founder',     -- sheet-import / founder / player
  import_key     text unique,                         -- sheet-import: "BP_match!123", so re-running never duplicates
  deleted        boolean not null default false,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists matches_venue_date on public.matches (venue, date);
create index if not exists matches_match_id   on public.matches (venue, match_id);
create index if not exists matches_phone      on public.matches (phone);

alter table public.matches enable row level security;
revoke all on public.matches from anon, authenticated;
revoke all on sequence public.matches_id_seq from anon, authenticated;

-- ── Admin check (same password as the founder page and RSVPs) ──
create or replace function public.admin_ok_(pw text) returns boolean
language sql stable security definer set search_path = public, extensions as $$
  select exists (select 1 from admin_secret where hash = encode(digest(coalesce(pw, ''), 'sha256'), 'hex'))
$$;
revoke all on function public.admin_ok_(text) from public, anon, authenticated;

-- Add one result: rows = [{ match_id, venue, date, type, stage, player_name, phone, partner,
-- opp1, opp2, scores, points_for, points_against, rank, notes }, …]. Returns rows added.
create or replace function public.admin_add_matches(pw text, rows jsonb) returns int
language plpgsql security definer set search_path = public, extensions as $$
declare n int;
begin
  if not admin_ok_(pw) then raise exception 'unauthorized' using errcode = '28000'; end if;
  if jsonb_typeof(rows) <> 'array' or jsonb_array_length(rows) = 0 then raise exception 'No rows'; end if;
  insert into matches (match_id, venue, date, type, stage, player_name, phone, partner, opp1, opp2,
                       scores, points_for, points_against, rank, notes, source)
  select upper(trim(r->>'match_id')), upper(r->>'venue'), (r->>'date')::date, r->>'type', nullif(r->>'stage', ''),
         trim(r->>'player_name'), nullif(regexp_replace(coalesce(r->>'phone', ''), '\D', '', 'g'), ''),
         nullif(r->>'partner', ''), nullif(r->>'opp1', ''), nullif(r->>'opp2', ''),
         nullif(r->>'scores', ''), nullif(r->>'points_for', '')::numeric, nullif(r->>'points_against', '')::numeric,
         nullif(r->>'rank', ''), nullif(r->>'notes', ''), 'founder'
  from jsonb_array_elements(rows) r;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.admin_add_matches(text, jsonb) from public;
grant execute on function public.admin_add_matches(text, jsonb) to anon, authenticated;

create or replace function public.admin_delete_match(pw text, v text, mid text) returns int
language plpgsql security definer set search_path = public, extensions as $$
declare n int;
begin
  if not admin_ok_(pw) then raise exception 'unauthorized' using errcode = '28000'; end if;
  update matches set deleted = true, updated_at = now() where venue = upper(v) and match_id = upper(mid) and not deleted;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.admin_delete_match(text, text, text) from public;
grant execute on function public.admin_delete_match(text, text, text) to anon, authenticated;

-- Next ID in the sheet's style: venue + AM/TM/PM + 3 digits (BPAM031).
create or replace function public.admin_next_match_id(pw text, v text, t text) returns text
language plpgsql stable security definer set search_path = public, extensions as $$
declare pre text; n int;
begin
  if not admin_ok_(pw) then raise exception 'unauthorized' using errcode = '28000'; end if;
  pre := upper(v) || case t when 'Americano' then 'AM' when 'Tournament' then 'TM' else 'PM' end;
  select coalesce(max(nullif(regexp_replace(match_id, '^' || pre, ''), '')::int), 0) + 1 into n
  from matches where match_id ~ ('^' || pre || '\d+$');
  return pre || lpad(n::text, 3, '0');
end $$;
revoke all on function public.admin_next_match_id(text, text, text) from public;
grant execute on function public.admin_next_match_id(text, text, text) to anon, authenticated;

create or replace function public.admin_recent_matches(pw text, days int default 30) returns jsonb
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if not admin_ok_(pw) then raise exception 'unauthorized' using errcode = '28000'; end if;
  return coalesce((
    select jsonb_agg(m order by m.date desc, m.match_id desc) from (
      select venue, match_id, date, type, stage, source,
             jsonb_agg(jsonb_build_object('name', player_name, 'partner', partner, 'opp1', opp1, 'opp2', opp2,
                                          'scores', scores, 'pf', points_for, 'pa', points_against, 'rank', rank) order by id) as players
      from matches where not deleted and date >= current_date - days
      group by venue, match_id, date, type, stage, source
    ) m), '[]'::jsonb);
end $$;
revoke all on function public.admin_recent_matches(text, int) from public;
grant execute on function public.admin_recent_matches(text, int) to anon, authenticated;

-- Player picker: everyone on a dashboard (Player_ID), name + phone.
create or replace function public.admin_players(pw text) returns jsonb
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if not admin_ok_(pw) then raise exception 'unauthorized' using errcode = '28000'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('name', player->>'name', 'phone', phone, 'venue', player->>'venue')
                                    order by player->>'name') from dashboard_cache), '[]'::jsonb);
end $$;
revoke all on function public.admin_players(text) from public;
grant execute on function public.admin_players(text) to anon, authenticated;
