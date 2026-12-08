-- ============================================================
--  DPC ratings in Python — run once in Supabase → SQL editor. Safe to run again.
--
--  rating_state holds two rows:
--    kind = 'input'   the sheet's Inputs tab, ADJUSTMENTS, Competitive_bonus and
--                     Player_ID, sent by DPC → Calculate (Ratings API Apps Script)
--    kind = 'output'  what ratings/run.py computed: every rating tab, ready to paste
--  Only the service_role key (Apps Script, GitHub Actions) can read or write it.
-- ============================================================
create table if not exists public.rating_state (
  kind       text primary key check (kind in ('input', 'output')),
  payload    jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.rating_state enable row level security;
revoke all on public.rating_state from anon, authenticated;
