-- DPC Wrap: who is opening it. Run once in Supabase → SQL Editor (after wrapped-share.sql). Safe to run again.
-- Each row: whose Wrap it was (the share code, never a phone), how it was opened, and a random id for the browser.
-- We can't know who the visitor is, only which player's Wrap they opened.
create table if not exists public.wrap_opens (
  id     bigint generated always as identity primary key,
  at     timestamptz not null default now(),
  code   text not null check (code ~ '^[0-9a-f]{32}$'),
  event  text not null check (event in ('open', 'finish', 'share')),
  how    text not null check (how in ('link', 'login', 'number')),   -- share link / password / number only
  vid    text not null check (length(vid) between 1 and 20),
  device text not null default '' check (device in ('', 'mobile', 'desktop'))
);

-- The website may only add rows: no reading, no edits.
alter table public.wrap_opens enable row level security;
revoke all on public.wrap_opens from anon, authenticated;
grant insert (code, event, how, vid, device) on public.wrap_opens to anon;
drop policy if exists "website can log" on public.wrap_opens;
create policy "website can log" on public.wrap_opens for insert to anon with check (true);

-- To read it: select * from wrap_opens_by_player;   (Supabase only, the website can't)
create or replace view public.wrap_opens_by_player with (security_invoker = true) as
with p as (
  select left(encode(sha256(convert_to('wrapped:' || key, 'UTF8')), 'hex'), 32) as code, player::jsonb->>'name' as name
  from public.dashboard_cache
)
select coalesce(p.name, 'Not on the player list') as player,
  count(*) filter (where o.event = 'open')                     as opens,
  count(*) filter (where o.event = 'open' and o.how = 'link')  as from_link,
  count(*) filter (where o.event = 'open' and o.how <> 'link') as from_login,
  count(distinct o.vid)                                        as devices,
  count(*) filter (where o.event = 'finish')                   as watched_to_end,
  count(*) filter (where o.event = 'share')                    as share_taps,
  to_char(max(o.at) at time zone 'Asia/Kolkata', 'DD Mon, HH24:MI') as last_opened
from public.wrap_opens o left join p using (code)
group by o.code, p.name
order by max(o.at) desc;
revoke all on public.wrap_opens_by_player from anon, authenticated;
