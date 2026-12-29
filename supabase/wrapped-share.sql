-- DPC Wrapped: personal share links. Run once in Supabase → SQL Editor.
-- The code in a link is the first 32 characters of sha256('wrapped:' + the player's key), so it can't be
-- guessed or turned back into the key. It returns only what the story draws: no phone, no partner or
-- opponent names (just how many played).
create or replace function public.wrapped_shared(t text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'name', split_part(trim(player::jsonb->>'name'), ' ', 1),
    'player', jsonb_build_object('name', player::jsonb->'name', 'venue', player::jsonb->'venue', 'ratingHistory', player::jsonb->'ratingHistory'),
    'matches', coalesce((
      select jsonb_agg(jsonb_build_object('date', m->'date', 'matchType', m->'matchType', 'rank', m->'rank', 'score', m->'score',
        'venue', m->'venue', 'playerName', m->'playerName',
        -- partners as a scrambled code: enough to count how many, not who
        'partner', case when coalesce(trim(m->>'partner'), '') <> '' then left(encode(sha256(convert_to(key || lower(trim(m->>'partner')), 'UTF8')), 'hex'), 8) end,
        'opponents', to_jsonb(array_fill(0, array[case when jsonb_typeof(m->'opponents') = 'array' then jsonb_array_length(m->'opponents') else 0 end]))))
      from jsonb_array_elements(matches::jsonb) m), '[]'::jsonb))
  from dashboard_cache
  where length(t) = 32 and left(encode(sha256(convert_to('wrapped:' || key, 'UTF8')), 'hex'), 32) = t
$$;
revoke all on function public.wrapped_shared(text) from public;
grant execute on function public.wrapped_shared(text) to anon, authenticated;
