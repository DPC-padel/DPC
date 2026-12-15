-- ============================================================
--  DPC — "Add your game": players add their own games.  Run in Supabase → SQL editor
--  (after matches.sql and lockdown.sql). Safe to run again — it also upgrades the first version.
--
--  On /play/ a player lists the 4 players (phone optional) and either
--    adds what they played → one or more rounds: who partnered whom + the score(s), or
--    plans a game         → shares the link on WhatsApp; friends join; anyone in it adds the score later.
--  Any other player confirms from the link (one confirm counts it); no answer in 24 hours → counts
--  anyway (the ratings job runs player_games_tick). Everyone's answer is kept and shown.
--  "That's wrong" while waiting → that player fixes the score (pg_correct): it becomes the score, they become
--  the scorer, answers reset and the 24h restarts, so the others (first scorer included) confirm it.
--  Only one correction: after that, "that's wrong" goes to DPC (disputed) as before.
--  Counted → per round, one Personal row per player in `matches` on that player's home board
--  (Player_ID venue; new players: the scorer's), win = 2 points, loss = 0.
--  Unrated new players get a starting rating (player_seeds) from the scorer's rating and the margins.
--
--  Players are recognised by their dashboard key (login hands it out), or, on the link without
--  logging in, by typing their phone number. Phones never leave the database.
--  rounds = [{ "a": [1,2], "b": [3,4], "sets": [[6,4],[3,6],[10,7]] }, …]  (seat numbers 1-4)
-- ============================================================

create table if not exists public.player_games (
  id           bigserial primary key,
  code         text not null unique default substr(md5(random()::text || clock_timestamp()::text), 1, 8),
  status       text not null default 'open' check (status in ('open', 'pending', 'confirmed', 'disputed', 'deleted')),
  added_by     text not null,             -- phone
  date         date not null default (now() at time zone 'Asia/Kolkata')::date,
  time         text,
  place        text,
  sets         jsonb,                     -- first version only (seats 1-2 v 3-4); now `rounds`
  scored_by    text,                      -- phone
  scored_at    timestamptz,
  confirmed_by text,
  confirmed_at timestamptz,
  auto         boolean not null default false,   -- counted after 24h with no answer
  checked      boolean not null default false,   -- founder looked at it
  note         text,                             -- "that's wrong" reason
  match_ids    text[],
  created_at   timestamptz not null default now()
);
alter table public.player_games add column if not exists rounds jsonb;
alter table public.player_games add column if not exists was_rounds jsonb;        -- the score before a player corrected it
alter table public.player_games add column if not exists corrected_at timestamptz;
alter table public.player_games add column if not exists rmin numeric;              -- planned game: rating range (optional)
alter table public.player_games add column if not exists rmax numeric;
create table if not exists public.player_game_seats (
  game_id bigint not null references public.player_games(id) on delete cascade,
  seat    int not null check (seat between 1 and 4),
  name    text not null,
  phone   text,                           -- null: added without a number
  primary key (game_id, seat)
);
alter table public.player_game_seats add column if not exists answer text;          -- yes / no
alter table public.player_game_seats add column if not exists answered_at timestamptz;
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

-- first version → rounds
update public.player_games set rounds = jsonb_build_array(jsonb_build_object('a', '[1,2]'::jsonb, 'b', '[3,4]'::jsonb, 'sets', sets))
where rounds is null and sets is not null;
drop function if exists public.pg_score(text, jsonb, text, text);
drop function if exists public.pg_check_sets_(jsonb);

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
-- Sets → [games for team a, games for team b, sets a won, sets b won]
create or replace function public.pg_tally_(s jsonb) returns int[]
language sql immutable as $$
  select array[coalesce(sum((x->>0)::int), 0), coalesce(sum((x->>1)::int), 0),
               count(*) filter (where (x->>0)::int > (x->>1)::int), count(*) filter (where (x->>0)::int < (x->>1)::int)]::int[]
  from jsonb_array_elements(coalesce(s, '[]'::jsonb)) x
$$;
create or replace function public.pg_check_rounds_(r jsonb) returns void
language plpgsql immutable as $$
declare x jsonb; t int[]; i int := 0;
begin
  if jsonb_typeof(r) <> 'array' or jsonb_array_length(r) = 0 then raise exception 'Add at least one score.'; end if;
  if jsonb_array_length(r) > 12 then raise exception 'That''s a lot of games — 12 at most.'; end if;
  for x in select * from jsonb_array_elements(r) loop
    i := i + 1;
    if (select array_agg(v::int order by v::int) from jsonb_array_elements_text(coalesce(x->'a', '[]') || coalesce(x->'b', '[]')) v) <> array[1,2,3,4]
       or jsonb_array_length(x->'a') <> 2 then raise exception 'Game %: pick who played with whom.', i; end if;
    if jsonb_typeof(x->'sets') <> 'array' or jsonb_array_length(x->'sets') = 0 or jsonb_array_length(x->'sets') > 5 then raise exception 'Game %: add the score.', i; end if;
    t := pg_tally_(x->'sets');
    if t[3] = t[4] and t[1] = t[2] then raise exception 'Game %: that score has no winner.', i; end if;
  end loop;
end $$;
revoke all on function public.pg_me_(text), public.pg_rating_(text), public.pg_venue_(text),
  public.pg_who_(bigint, text, text) from public, anon, authenticated;

-- ── counted → matches rows + starting ratings ────────────────
create or replace function public.pg_confirm_(gid bigint, by_phone text, is_auto boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  g player_games; r jsonb; t int[]; a_won boolean; s record; on_a boolean; mates text[]; opps text[];
  v text; mid text; n int; ids text[] := '{}'; round_ids text[]; fallback text;
  anchor_seat int; anchor numeric; est numeric; cnt int; margin numeric;
begin
  select * into g from player_games where id = gid for update;
  if g.status not in ('pending', 'disputed') then return; end if;
  fallback := coalesce(pg_venue_(g.scored_by), pg_venue_(g.added_by), 'BP');

  for r in select * from jsonb_array_elements(g.rounds) loop
    t := pg_tally_(r->'sets');
    a_won := t[3] > t[4] or (t[3] = t[4] and t[1] > t[2]);
    round_ids := '{}';
    for s in select * from player_game_seats where game_id = gid order by seat loop
      on_a := r->'a' @> to_jsonb(s.seat);
      select array_agg(name order by seat) filter (where seat <> s.seat and (r->'a' @> to_jsonb(seat)) = on_a),
             array_agg(name order by seat) filter (where (r->'a' @> to_jsonb(seat)) <> on_a)
        into mates, opps from player_game_seats where game_id = gid;
      v := coalesce(pg_venue_(s.phone), fallback);
      -- one Personal match ID per round per board
      mid := (select m from unnest(round_ids) m where m like v || 'PM%' limit 1);
      if mid is null then
        select coalesce(max(nullif(regexp_replace(match_id, '^' || v || 'PM', ''), '')::int), 0) + 1 into n
        from matches where match_id ~ ('^' || v || 'PM\d+$');
        mid := v || 'PM' || lpad(n::text, 3, '0');
        round_ids := round_ids || mid; ids := ids || mid;
      end if;
      insert into matches (match_id, venue, date, type, player_name, phone, partner, opp1, opp2, scores,
                           points_for, points_against, result, source, notes)
      values (mid, v, g.date, 'Personal', s.name, s.phone, mates[1], opps[1], opps[2],
              (select string_agg(case when on_a then (x->>0) || '-' || (x->>1) else (x->>1) || '-' || (x->>0) end, ' ')
                 from jsonb_array_elements(r->'sets') x),
              case when on_a = a_won then 2 else 0 end,
              case when on_a then t[2] else t[1] end,
              case when on_a = a_won then 'W' else 'L' end,
              'player', 'Added by player · game ' || g.code || case when is_auto then ' · auto' else '' end);
    end loop;
  end loop;

  -- New, unrated players: average over the rounds of — partnering the anchor: the anchor's rating;
  -- against the anchor: the anchor's rating minus half the anchor's game margin (lost 4-6 → -0.1).
  select seat, x.r into anchor_seat, anchor from (
    select seat, pg_rating_(phone) r, (phone = g.scored_by) me from player_game_seats where game_id = gid) x
  where x.r is not null order by me desc, seat limit 1;
  if anchor is not null then
    for s in select * from player_game_seats where game_id = gid and seat <> anchor_seat loop
      if pg_rating_(s.phone) is not null or exists (select 1 from matches where lower(trim(player_name)) = lower(trim(s.name))
           and not deleted and source <> 'player') then continue; end if;
      est := 0; cnt := 0;
      for r in select * from jsonb_array_elements(g.rounds) loop
        t := pg_tally_(r->'sets');
        margin := (t[1] - t[2])::numeric / greatest(t[1] + t[2], 1);
        if not (r->'a' @> to_jsonb(anchor_seat)) then margin := -margin; end if;
        est := est + anchor - case when (r->'a' @> to_jsonb(s.seat)) = (r->'a' @> to_jsonb(anchor_seat)) then 0 else 0.5 * margin end;
        cnt := cnt + 1;
      end loop;
      insert into player_seeds (name_key, venue, seed, game_id)
      values (lower(trim(s.name)), coalesce(pg_venue_(s.phone), fallback), round(est / cnt, 2), gid)
      on conflict do nothing;
    end loop;
  end if;

  update player_games set status = 'confirmed', confirmed_by = by_phone, confirmed_at = now(),
         auto = is_auto, match_ids = ids where id = gid;
end $$;
revoke all on function public.pg_confirm_(bigint, text, boolean) from public, anon, authenticated;

-- From the ratings job (service key): pending > 24h → counts. Returns how many.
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

-- g = { date, time, place, rounds (null for a planned game), seats: [{seat 2-4, name, member?, phone?}] }
--   member = picked from the search (we know their number); else a new player, phone optional.
create or replace function public.pg_create(k text, g jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare me text := pg_me_(k); gid bigint; c text; s jsonb; ph text; nm text;
        played boolean := jsonb_typeof(g->'rounds') = 'array';
begin
  if me is null then raise exception 'Please log in again.'; end if;
  if (select count(*) from player_games where added_by = me
      and (created_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date) >= 3 then
    raise exception 'You can add 3 games a day.';
  end if;
  if played then perform pg_check_rounds_(g->'rounds'); end if;
  if (g->>'rmin')::numeric not between 1 and 7 or (g->>'rmax')::numeric not between 1 and 7
     or (g->>'rmin')::numeric > (g->>'rmax')::numeric then raise exception 'Check the rating range.'; end if;
  insert into player_games (status, added_by, date, time, place, rounds, scored_by, scored_at, rmin, rmax)
  values (case when played then 'pending' else 'open' end, me,
          coalesce(nullif(g->>'date', '')::date, (now() at time zone 'Asia/Kolkata')::date),
          nullif(left(g->>'time', 30), ''), nullif(left(g->>'place', 60), ''),
          case when played then g->'rounds' end, case when played then me end, case when played then now() end,
          case when not played then round((g->>'rmin')::numeric, 1) end, case when not played then round((g->>'rmax')::numeric, 1) end)
  returning id, code into gid, c;
  insert into player_game_seats (game_id, seat, name, phone) values (gid, 1, (select player->>'name' from dashboard_cache where phone = me), me);
  for s in select * from jsonb_array_elements(coalesce(g->'seats', '[]'::jsonb)) loop
    nm := trim(coalesce(s->>'name', '')); ph := pg_d10_(s->>'phone');
    if nm = '' or (s->>'seat')::int not between 2 and 4 then continue; end if;
    if (s->>'member')::boolean then        -- picked from the search → their registered phone
      select phone, player->>'name' into ph, nm from dashboard_cache where lower(player->>'name') = lower(trim(s->>'name')) limit 1;
      if ph is null then raise exception 'Couldn''t find % — add them as a new player.', trim(s->>'name'); end if;
    elsif ph is not null then
      if length(ph) < 10 then raise exception 'Check the phone number for %.', nm; end if;
      nm := coalesce((select player->>'name' from dashboard_cache where phone = ph), nm);
    end if;
    if ph is not null and exists (select 1 from player_game_seats where game_id = gid and phone = ph) then raise exception '% is in the game twice.', nm; end if;
    insert into player_game_seats (game_id, seat, name, phone) values (gid, (s->>'seat')::int, nm, ph);
  end loop;
  if played and (select count(*) from player_game_seats where game_id = gid) < 4 then raise exception 'Add all 4 players.'; end if;
  return c;
end $$;

-- The game behind a link. `you` = your seat if we know who you are.
create or replace function public.pg_view(c text, k text default null, ph text default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare g player_games;
begin
  select * into g from player_games where code = c and status <> 'deleted'
    and not (status = 'open' and date < (now() at time zone 'Asia/Kolkata')::date - 1);
  if g.id is null then raise exception 'This game link doesn''t work any more.'; end if;
  return jsonb_build_object('code', g.code, 'status', g.status, 'date', g.date, 'time', g.time, 'place', g.place,
    'rounds', g.rounds, 'was', g.was_rounds, 'corrected_at', g.corrected_at, 'auto', g.auto, 'scored_at', g.scored_at, 'confirmed_at', g.confirmed_at, 'note', g.note,
    'added_by', (select name from player_game_seats where game_id = g.id and phone = g.added_by),
    'scored_by_seat', (select seat from player_game_seats where game_id = g.id and phone = g.scored_by),
    'confirmed_by', (select name from player_game_seats where game_id = g.id and phone = g.confirmed_by),
    'you', pg_who_(g.id, k, ph), 'rmin', g.rmin, 'rmax', g.rmax, 'my_rating', pg_rating_(pg_me_(k)),
    'seats', (select jsonb_agg(jsonb_build_object('seat', seat, 'name', name, 'rating', pg_rating_(phone),
                'has_phone', phone is not null, 'answer', answer, 'answered_at', answered_at,
                'member', exists (select 1 from dashboard_cache d where d.phone = s.phone)) order by seat)
              from player_game_seats s where game_id = g.id));
end $$;

-- Your games, newest first.
create or replace function public.pg_mine(k text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me text := pg_me_(k);
begin
  if me is null then raise exception 'Please log in again.'; end if;
  return coalesce((select jsonb_agg(pg_view(g.code, k) order by g.created_at desc) from player_games g
    where g.status <> 'deleted' and g.created_at > now() - interval '30 days'
      and not (g.status = 'open' and g.date < (now() at time zone 'Asia/Kolkata')::date - 1)   -- planned for the 14th: gone after the 15th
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
  insert into player_game_seats (game_id, seat, name, phone) values (g.id, seat_no, nm, p);
  return pg_view(c, k, p);
end $$;

-- Anyone in a planned game adds the score(s); the others then confirm.
create or replace function public.pg_score(c text, rounds jsonb, k text default null, ph text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g player_games; me int;
begin
  select * into g from player_games where code = c for update;
  if g.status is distinct from 'open' then raise exception 'The score is already in.'; end if;
  me := pg_who_(g.id, k, ph);
  if me is null then raise exception 'Only players in this game can add the score.'; end if;
  if (select count(*) from player_game_seats where game_id = g.id) < 4 then raise exception 'All 4 spots need a player first.'; end if;
  perform pg_check_rounds_(pg_score.rounds);
  update player_games set status = 'pending', rounds = pg_score.rounds, scored_at = now(),
         scored_by = (select phone from player_game_seats where game_id = g.id and seat = me) where id = g.id;
  return pg_view(c, k, ph);
end $$;

-- Any other player: ok = true confirms (the first one counts the game), false = "that's wrong".
create or replace function public.pg_answer(c text, ok boolean, note text default null, k text default null, ph text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g player_games; me int; my_phone text;
begin
  select * into g from player_games where code = c for update;
  if g.status not in ('pending', 'confirmed', 'disputed') then raise exception 'There''s no score to confirm yet.'; end if;
  me := pg_who_(g.id, k, ph);
  if me is null then raise exception 'That number isn''t in this game.'; end if;
  my_phone := (select phone from player_game_seats where game_id = g.id and seat = me);
  if my_phone = g.scored_by then raise exception 'You added this score — another player confirms it.'; end if;
  update player_game_seats set answer = case when ok then 'yes' else 'no' end, answered_at = now() where game_id = g.id and seat = me;
  if ok and g.status = 'pending' then perform pg_confirm_(g.id, my_phone, false);
  elsif not ok then
    update player_games set note = left(coalesce(pg_answer.note, ''), 200), checked = false,
           status = case when status = 'pending' then 'disputed' else status end where id = g.id;
  end if;
  return pg_view(c, k, ph);
end $$;

-- A player who isn't the scorer fixes a waiting score (same games and teams, new numbers). Once per game.
create or replace function public.pg_correct(c text, rounds jsonb, note text default null, k text default null, ph text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g player_games; me int; my_phone text;
begin
  select * into g from player_games where code = c for update;
  if g.status is distinct from 'pending' then raise exception 'This score can''t be changed now. Tap "That''s wrong" and DPC will check it.'; end if;
  if g.was_rounds is not null then raise exception 'This score was already corrected once. Tap "That''s wrong" and DPC will check it.'; end if;
  me := pg_who_(g.id, k, ph);
  if me is null then raise exception 'That number isn''t in this game.'; end if;
  my_phone := (select phone from player_game_seats where game_id = g.id and seat = me);
  if my_phone = g.scored_by then raise exception 'You added this score — another player confirms it.'; end if;
  perform pg_check_rounds_(pg_correct.rounds);
  if jsonb_array_length(pg_correct.rounds) <> jsonb_array_length(g.rounds) or exists (
       select 1 from jsonb_array_elements(pg_correct.rounds) with ordinality n(x, i)
       join jsonb_array_elements(g.rounds) with ordinality o(x, i) using (i)
       where n.x->'a' <> o.x->'a' or n.x->'b' <> o.x->'b') then
    raise exception 'Keep the same games and teams — only change the numbers.'; end if;
  if pg_correct.rounds = g.rounds then raise exception 'That''s the same score. Tap Confirm if it''s right.'; end if;
  update player_games set was_rounds = g.rounds, rounds = pg_correct.rounds, scored_by = my_phone, scored_at = now(),
         corrected_at = now(), note = nullif(left(coalesce(pg_correct.note, ''), 200), ''), checked = false where id = g.id;
  update player_game_seats set answer = null, answered_at = null where game_id = g.id;
  return pg_view(c, k, ph);
end $$;
revoke all on function public.pg_correct(text, jsonb, text, text, text) from public;
grant execute on function public.pg_correct(text, jsonb, text, text, text) to anon, authenticated;

-- The player who made a game deletes it, any time before it counts.
create or replace function public.pg_delete(c text, k text default null, ph text default null) returns void
language plpgsql security definer set search_path = public as $$
declare g player_games;
begin
  select * into g from player_games where code = c and status <> 'deleted' for update;
  if g.id is null then raise exception 'This game is already gone.'; end if;
  if pg_who_(g.id, k, ph) is distinct from 1 then raise exception 'Only the player who made this game can delete it.'; end if;
  if g.status = 'confirmed' then raise exception 'This game already counts on ratings, so it can''t be deleted. Ask DPC.'; end if;
  update player_games set status = 'deleted' where id = g.id;
end $$;

-- A player who joined a planned game leaves it; the spot opens up again.
create or replace function public.pg_leave(c text, k text default null, ph text default null) returns void
language plpgsql security definer set search_path = public as $$
declare g player_games; me int;
begin
  select * into g from player_games where code = c and status <> 'deleted' for update;
  if g.id is null then raise exception 'This game is already gone.'; end if;
  me := pg_who_(g.id, k, ph);
  if me is null then raise exception 'You''re not in this game.'; end if;
  if me = 1 then raise exception 'You made this game. Delete it instead.'; end if;
  if g.status <> 'open' then raise exception 'This game is already played, so you can''t leave it.'; end if;
  delete from player_game_seats where game_id = g.id and seat = me;
end $$;
revoke all on function public.pg_delete(text, text, text), public.pg_leave(text, text, text) from public;
grant execute on function public.pg_delete(text, text, text), public.pg_leave(text, text, text) to anon, authenticated;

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
      'rounds', g.rounds, 'was', g.was_rounds, 'auto', g.auto, 'checked', g.checked, 'note', g.note, 'match_ids', g.match_ids, 'created_at', g.created_at,
      'added_by', (select name from player_game_seats where game_id = g.id and phone = g.added_by),
      'scored_by', (select name from player_game_seats where game_id = g.id and phone = g.scored_by),
      'confirmed_by', (select name from player_game_seats where game_id = g.id and phone = g.confirmed_by),
      'seats', (select jsonb_agg(jsonb_build_object('seat', seat, 'name', name, 'phone', phone, 'answer', answer) order by seat)
                from player_game_seats where game_id = g.id)) order by g.created_at desc)
    from player_games g where g.status <> 'deleted' and g.created_at > now() - interval '30 days'), '[]'::jsonb);
end $$;
-- what: confirm (pending/disputed → counts) | checked (looked at it) | delete (and its match rows)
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
