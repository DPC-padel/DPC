-- ============================================================
--  DPC — "Add your game": players add their own games.  Run once in Supabase → SQL editor
--  (after matches.sql and lockdown.sql). Safe to run again.
--
--  Two ways in, both on /play/:
--    plan a game  → share the link on WhatsApp, friends join a seat, anyone in it adds the score later
--    played one   → add players + sets, the other team confirms from the link
--  The other team confirms or disputes. No answer in 24 hours → counts anyway (auto) and the
--  founder page flags it for a look. Confirmed → one Personal row per player in `matches`, on that
--  player's home board (Player_ID venue; new players: the scorer's), win = 2 points, loss = 0.
--  Unrated new players get a starting rating (player_seeds) from the scorer's rating and the margin.
--
--  Players are recognised by their dashboard key (login hands it out), or, on the link without
--  logging in, by typing their phone number. Phones never leave the database.
--  Seats 1-2 are one team, 3-4 the other.
-- ============================================================

create table if not exists public.player_games (
  id           bigserial primary key,
  code         text not null unique default substr(md5(random()::text || clock_timestamp()::text), 1, 8),
  status       text not null default 'open' check (status in ('open', 'pending', 'confirmed', 'disputed', 'deleted')),
  added_by     text not null,             -- phone
  date         date not null default (now() at time zone 'Asia/Kolkata')::date,
  time         text,
  place        text,
  sets         jsonb,                     -- [[6,4],[3,6],[10,7]], seats 1-2 first
  scored_by    text,                      -- phone
  scored_at    timestamptz,
  confirmed_by text,
  confirmed_at timestamptz,
  auto         boolean not null default false,   -- counted after 24h with no answer
  checked      boolean not null default false,   -- founder looked at it
  note         text,                             -- dispute reason
  match_ids    text[],
  created_at   timestamptz not null default now()
);
create table if not exists public.player_game_seats (
  game_id bigint not null references public.player_games(id) on delete cascade,
  seat    int not null check (seat between 1 and 4),
  name    text not null,
  phone   text,
  primary key (game_id, seat)
);
create table if not exists public.player_seeds (
  name_key text not null,                 -- lower(trim(name)), as the ratings engine keys names
  venue    text not null check (venue in ('BP', 'FS', 'NP')),
  seed     numeric not null,
  game_id  bigint,
  created_at timestamptz not null default now(),
  primary key (name_key, venue)
);
alter table public.player_games enable row level security;
alter table public.player_game_seats enable row level security;
alter table public.player_seeds enable row level security;
revoke all on public.player_games, public.player_game_seats, public.player_seeds from anon, authenticated;
revoke all on sequence public.player_games_id_seq from anon, authenticated;

-- ── helpers (not callable from the site) ─────────────────────
create or replace function public.pg_d10_(p text) returns text language sql immutable as $$
  select nullif(right(regexp_replace(coalesce(p, ''), '\D', '', 'g'), 10), '')
$$;
create or replace function public.pg_me_(k text) returns text
language sql stable security definer set search_path = public as $$
  select phone from dashboard_cache where key = k and length(k) = 64
$$;
create or replace function public.pg_rating_(ph text) returns numeric
language sql stable security definer set search_path = public as $$
  select nullif(player->>'rating', '')::numeric from dashboard_cache where phone = ph
$$;
create or replace function public.pg_venue_(ph text) returns text
language sql stable security definer set search_path = public as $$
  select case when v ilike 'b%' then 'BP' when v ilike 'f%' then 'FS' when v ilike 'n%' then 'NP' end
  from (select player->>'venue' v from dashboard_cache where phone = ph) x
$$;
-- Who is asking: the logged-in player (key), else a typed phone that sits in this game.
create or replace function public.pg_who_(g bigint, k text, ph text) returns int
language sql stable security definer set search_path = public as $$
  select seat from player_game_seats
  where game_id = g and phone is not null and phone = coalesce(pg_me_(k), pg_d10_(ph)) limit 1
$$;
-- Sets → [games for seats 1-2, games against, sets won, sets lost]
create or replace function public.pg_tally_(s jsonb) returns int[]
language sql immutable as $$
  select array[coalesce(sum((x->>0)::int), 0), coalesce(sum((x->>1)::int), 0),
               count(*) filter (where (x->>0)::int > (x->>1)::int), count(*) filter (where (x->>0)::int < (x->>1)::int)]::int[]
  from jsonb_array_elements(coalesce(s, '[]'::jsonb)) x
$$;
create or replace function public.pg_check_sets_(s jsonb) returns void
language plpgsql immutable as $$
declare t int[];
begin
  if jsonb_typeof(s) <> 'array' or jsonb_array_length(s) = 0 or jsonb_array_length(s) > 5 then raise exception 'Add the score of each set.'; end if;
  t := pg_tally_(s);
  if t[3] = t[4] and t[1] = t[2] then raise exception 'That score has no winner.'; end if;
end $$;
revoke all on function public.pg_me_(text), public.pg_rating_(text), public.pg_venue_(text),
  public.pg_who_(bigint, text, text) from public, anon, authenticated;

-- ── confirmed → matches rows + starting ratings ──────────────
create or replace function public.pg_confirm_(gid bigint, by_phone text, is_auto boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  g player_games; t int[]; a_won boolean; s record; mates text[]; opps text[]; v text; mid text; n int;
  anchor_seat int; anchor numeric; margin numeric; ids text[] := '{}'; fallback text;
begin
  select * into g from player_games where id = gid for update;
  if g.status not in ('pending', 'disputed') then return; end if;
  t := pg_tally_(g.sets);
  a_won := t[3] > t[4] or (t[3] = t[4] and t[1] > t[2]);
  fallback := coalesce(pg_venue_(g.scored_by), pg_venue_(g.added_by), 'BP');

  -- Starting rating anchor: the scorer, else any rated player in the game.
  select seat, r into anchor_seat, anchor from (
    select seat, pg_rating_(phone) r, (phone = g.scored_by) me from player_game_seats where game_id = gid) x
  where r is not null order by me desc, seat limit 1;

  for s in select * from player_game_seats where game_id = gid order by seat loop
    select array_agg(name order by seat) filter (where seat <> s.seat and (seat <= 2) = (s.seat <= 2)),
           array_agg(name order by seat) filter (where (seat <= 2) <> (s.seat <= 2))
      into mates, opps from player_game_seats where game_id = gid;
    v := coalesce(pg_venue_(s.phone), fallback);
    -- one Personal match ID per board this game lands on
    mid := (select m from unnest(ids) m where m like v || 'PM%' limit 1);
    if mid is null then
      select coalesce(max(nullif(regexp_replace(match_id, '^' || v || 'PM', ''), '')::int), 0) + 1 into n
      from matches where match_id ~ ('^' || v || 'PM\d+$');
      mid := v || 'PM' || lpad(n::text, 3, '0');
      ids := ids || mid;
    end if;
    insert into matches (match_id, venue, date, type, player_name, phone, partner, opp1, opp2, scores,
                         points_for, points_against, result, source, notes)
    values (mid, v, g.date, 'Personal', s.name, s.phone, mates[1], opps[1], opps[2],
            (select string_agg(case when s.seat <= 2 then (x->>0) || '-' || (x->>1) else (x->>1) || '-' || (x->>0) end, ' ')
               from jsonb_array_elements(g.sets) x),
            case when (s.seat <= 2) = a_won then 2 else 0 end,
            case when s.seat <= 2 then t[2] else t[1] end,
            case when (s.seat <= 2) = a_won then 'W' else 'L' end,
            'player', 'Added by player · game ' || g.code || case when is_auto then ' · auto' else '' end);

    -- New, unrated player: partner of the anchor starts at the anchor's rating; an opponent
    -- at the anchor's rating minus half the game margin (lost 4-6 → -0.1, won 6-3 → +0.17).
    if anchor is not null and pg_rating_(s.phone) is null
       and not exists (select 1 from matches where lower(trim(player_name)) = lower(trim(s.name)) and not deleted and source <> 'player') then
      margin := (t[1] - t[2])::numeric / greatest(t[1] + t[2], 1);
      if anchor_seat > 2 then margin := -margin; end if;
      insert into player_seeds (name_key, venue, seed, game_id)
      values (lower(trim(s.name)), v,
              round(anchor - case when (s.seat <= 2) = (anchor_seat <= 2) then 0 else 0.5 * margin end, 2), gid)
      on conflict do nothing;
    end if;
  end loop;
  update player_games set status = 'confirmed', confirmed_by = by_phone, confirmed_at = now(),
         auto = is_auto, match_ids = ids where id = gid;
end $$;
revoke all on function public.pg_confirm_(bigint, text, boolean) from public, anon, authenticated;

-- Hourly from the Ratings API (service key): pending > 24h → counts. Returns how many.
create or replace function public.player_games_tick() returns int
language plpgsql security definer set search_path = public as $$
declare g record; n int := 0;
begin
  for g in select id from player_games where status = 'pending' and scored_at < now() - interval '24 hours' loop
    perform pg_confirm_(g.id, null, true); n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.player_games_tick() from public, anon, authenticated;

-- ── for players (the /play/ page) ────────────────────────────
-- Name search for the player picker: names and ratings only.
create or replace function public.pg_search(k text, q text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if pg_me_(k) is null then raise exception 'Please log in again.'; end if;
  return coalesce((select jsonb_agg(x) from (
    select player->>'name' as name, player->>'rating' as rating from dashboard_cache
    where player->>'name' ilike '%' || trim(q) || '%' and length(trim(q)) >= 2 and phone <> pg_me_(k)
    order by player->>'name' limit 8) x), '[]'::jsonb);
end $$;

-- g = { date, time, place, sets (null for a planned game), seats: [{seat 2-4, name, phone?}] }
create or replace function public.pg_create(k text, g jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare me text := pg_me_(k); gid bigint; c text; s jsonb; ph text; nm text; played boolean := g->'sets' is not null and jsonb_typeof(g->'sets') = 'array';
begin
  if me is null then raise exception 'Please log in again.'; end if;
  if (select count(*) from player_games where added_by = me
      and (created_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date) >= 3 then
    raise exception 'You can add 3 games a day.';
  end if;
  if played then perform pg_check_sets_(g->'sets'); end if;
  insert into player_games (status, added_by, date, time, place, sets, scored_by, scored_at)
  values (case when played then 'pending' else 'open' end, me,
          coalesce(nullif(g->>'date', '')::date, (now() at time zone 'Asia/Kolkata')::date),
          nullif(g->>'time', ''), nullif(left(g->>'place', 60), ''),
          case when played then g->'sets' end, case when played then me end, case when played then now() end)
  returning id, code into gid, c;
  insert into player_game_seats values (gid, 1, (select player->>'name' from dashboard_cache where phone = me), me);
  for s in select * from jsonb_array_elements(coalesce(g->'seats', '[]'::jsonb)) loop
    nm := trim(s->>'name'); ph := pg_d10_(s->>'phone');
    if nm = '' or (s->>'seat')::int not between 2 and 4 then continue; end if;
    if ph is null then   -- picked from the search → their registered phone
      select phone, player->>'name' into ph, nm from dashboard_cache where lower(player->>'name') = lower(nm) limit 1;
      if ph is null then raise exception 'Add a phone number for %.', trim(s->>'name'); end if;
    elsif length(ph) < 10 then raise exception 'Check the phone number for %.', nm;
    else nm := coalesce((select player->>'name' from dashboard_cache where phone = ph), nm);
    end if;
    if exists (select 1 from player_game_seats where game_id = gid and phone = ph) then raise exception '% is in the game twice.', nm; end if;
    insert into player_game_seats values (gid, (s->>'seat')::int, nm, ph);
  end loop;
  if played and (select count(*) from player_game_seats where game_id = gid) < 4 then raise exception 'A played game needs all 4 players.'; end if;
  return c;
end $$;

-- The game behind a link. `you` = your seat if we know who you are.
create or replace function public.pg_view(c text, k text default null, ph text default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare g player_games;
begin
  select * into g from player_games where code = c and status <> 'deleted';
  if g.id is null then raise exception 'This game link doesn''t work any more.'; end if;
  return jsonb_build_object('code', g.code, 'status', g.status, 'date', g.date, 'time', g.time, 'place', g.place,
    'sets', g.sets, 'auto', g.auto, 'scored_at', g.scored_at, 'note', g.note,
    'added_by', (select name from player_game_seats where game_id = g.id and phone = g.added_by),
    'scored_by_seat', (select seat from player_game_seats where game_id = g.id and phone = g.scored_by),
    'you', pg_who_(g.id, k, ph),
    'seats', (select jsonb_agg(jsonb_build_object('seat', seat, 'name', name,
                'rating', pg_rating_(phone), 'member', exists (select 1 from dashboard_cache d where d.phone = s.phone)) order by seat)
              from player_game_seats s where game_id = g.id));
end $$;

-- Your games, newest first (dashboard / play page list).
create or replace function public.pg_mine(k text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me text := pg_me_(k);
begin
  if me is null then raise exception 'Please log in again.'; end if;
  return coalesce((select jsonb_agg(pg_view(g.code, k) order by g.created_at desc) from player_games g
    where g.status <> 'deleted' and g.created_at > now() - interval '30 days'
      and exists (select 1 from player_game_seats s where s.game_id = g.id and s.phone = me)), '[]'::jsonb);
end $$;

-- Take an empty seat in a planned game.
create or replace function public.pg_join(c text, seat_no int, nm text, ph text, k text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g player_games; p text := coalesce(pg_me_(k), pg_d10_(ph));
begin
  select * into g from player_games where code = c for update;
  if g.status is distinct from 'open' then raise exception 'This game is already played.'; end if;
  if p is null or length(p) < 10 then raise exception 'Add your 10-digit number.'; end if;
  if seat_no not between 2 and 4 or exists (select 1 from player_game_seats where game_id = g.id and seat = seat_no) then raise exception 'That spot is taken.'; end if;
  if exists (select 1 from player_game_seats where game_id = g.id and phone = p) then raise exception 'You''re already in this game.'; end if;
  nm := coalesce((select player->>'name' from dashboard_cache where phone = p), nullif(trim(nm), ''));
  if nm is null then raise exception 'Add your name.'; end if;
  insert into player_game_seats values (g.id, seat_no, nm, p);
  return pg_view(c, k, p);
end $$;

-- Anyone in a planned game adds the score; the other team then confirms.
create or replace function public.pg_score(c text, sets jsonb, k text default null, ph text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g player_games; me int;
begin
  select * into g from player_games where code = c for update;
  if g.status is distinct from 'open' then raise exception 'The score is already in.'; end if;
  me := pg_who_(g.id, k, ph);
  if me is null then raise exception 'Only players in this game can add the score.'; end if;
  if (select count(*) from player_game_seats where game_id = g.id) < 4 then raise exception 'All 4 spots need a player first.'; end if;
  perform pg_check_sets_(pg_score.sets);   -- seats 1-2 first
  update player_games set status = 'pending', sets = pg_score.sets, scored_by = (select phone from player_game_seats where game_id = g.id and seat = me),
         scored_at = now() where id = g.id;
  return pg_view(c, k, ph);
end $$;

-- The other team: ok = true confirms, false disputes (with a note).
create or replace function public.pg_answer(c text, ok boolean, note text default null, k text default null, ph text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g player_games; me int; sc int;
begin
  select * into g from player_games where code = c;
  if g.status is distinct from 'pending' then raise exception 'Nothing to confirm on this game.'; end if;
  me := pg_who_(g.id, k, ph);
  sc := (select seat from player_game_seats where game_id = g.id and phone = g.scored_by);
  if me is null or (me <= 2) = (sc <= 2) then raise exception 'Only the other team can confirm this score.'; end if;
  if ok then perform pg_confirm_(g.id, (select phone from player_game_seats where game_id = g.id and seat = me), false);
  else update player_games set status = 'disputed', note = left(coalesce(pg_answer.note, ''), 200) where id = g.id; end if;
  return pg_view(c, k, ph);
end $$;

revoke all on function public.pg_search(text, text), public.pg_create(text, jsonb), public.pg_view(text, text, text),
  public.pg_mine(text), public.pg_join(text, int, text, text, text), public.pg_score(text, jsonb, text, text),
  public.pg_answer(text, boolean, text, text, text) from public;
grant execute on function public.pg_search(text, text), public.pg_create(text, jsonb), public.pg_view(text, text, text),
  public.pg_mine(text), public.pg_join(text, int, text, text, text), public.pg_score(text, jsonb, text, text),
  public.pg_answer(text, boolean, text, text, text) to anon, authenticated;

-- ── for the founder page ─────────────────────────────────────
create or replace function public.admin_player_games(pw text) returns jsonb
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if not admin_ok_(pw) then raise exception 'unauthorized' using errcode = '28000'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'code', g.code, 'status', g.status, 'date', g.date,
      'sets', g.sets, 'auto', g.auto, 'checked', g.checked, 'note', g.note, 'match_ids', g.match_ids, 'created_at', g.created_at,
      'added_by', (select name from player_game_seats where game_id = g.id and phone = g.added_by),
      'seats', (select jsonb_agg(jsonb_build_object('seat', seat, 'name', name, 'phone', phone) order by seat)
                from player_game_seats where game_id = g.id)) order by g.created_at desc)
    from player_games g where g.status <> 'deleted' and g.created_at > now() - interval '30 days'), '[]'::jsonb);
end $$;
-- what: confirm (pending/disputed → counts) | checked (seen an auto one) | delete (and its match rows)
create or replace function public.admin_player_game(pw text, gid bigint, what text) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare g player_games;
begin
  if not admin_ok_(pw) then raise exception 'unauthorized' using errcode = '28000'; end if;
  select * into g from player_games where id = gid;
  if what = 'confirm' then perform pg_confirm_(gid, 'admin', false); update player_games set checked = true where id = gid;
  elsif what = 'checked' then update player_games set checked = true where id = gid;
  elsif what = 'delete' then
    update matches set deleted = true, updated_at = now() where source = 'player' and notes like '%game ' || g.code || '%';
    delete from player_seeds where game_id = gid;
    update player_games set status = 'deleted' where id = gid;
  else raise exception 'Unknown action'; end if;
end $$;
revoke all on function public.admin_player_games(text), public.admin_player_game(text, bigint, text) from public;
grant execute on function public.admin_player_games(text), public.admin_player_game(text, bigint, text) to anon, authenticated;
