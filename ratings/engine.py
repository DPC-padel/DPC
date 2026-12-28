"""DPC ratings — the Rating&Ranking sheet's formulas, as code.

Inputs (plain dicts/lists, so the same code runs on the Supabase data or a sheet export):
  matches      [{venue, type, player_name, points_for, points_against, rank, result, score, stage}]
  adjustments  [{event, name, am_pts, am_mp, tm_pts, tm_mp, tm_w, tm_l, tm_f, tm_a, score, wr_bonus}]
  inputs       {(venue, name_key): {"initial_r": x, "manual_bonus": y, "weighted_override": z (rare)}}
  bonus        {name_key: {"BP": x, "FS": y, "NP": z}}       (Competitive_bonus)
  order        {venue: [names in the order they first appeared]}  (keeps the sheet's row order)

compute(...) → {venue: [row dict per listed player, in list order]} with the same columns
as the *_final, *_Americano, *_tournament and FS_personal tabs.

Sheets matches names case-insensitively (COUNTIFS / SUMIFS / VLOOKUP), so we do too.
"""
from decimal import Decimal, ROUND_HALF_UP
import math

# Per-venue rules, read off BP_final / FS_final / NP_final.
VENUES = {
    "BP": dict(count_from=("BP", "FS"), personal_from=("BP", "FS"), semi_base=3.0,
               initial_weight=((5, .7), (10, .6), (15, .5), (20, .4)), initial_weight_after=.2,
               matches_bonus=.002, round_tournament_bonus=True, bonus_from=("BP", "FS")),
    "FS": dict(count_from=("FS", "BP"), personal_from=("FS",), semi_base=2.0,
               initial_weight=((5, .6), (10, .5), (15, .4), (20, .3)), initial_weight_after=.2,
               matches_bonus=.001, round_tournament_bonus=False, bonus_from=("BP", "FS")),
    "NP": dict(count_from=("NP",), personal_from=("NP",), semi_base=3.0,
               initial_weight=((5, .7), (10, .6), (15, .5), (20, .4)), initial_weight_after=.2,
               matches_bonus=.002, round_tournament_bonus=True, bonus_from=("NP",)),
}
AMERICANO_POINTS = {1: 12, 2: 10, 3: 8, 4: 6, 5: 5, 6: 3, 7: 2, 8: 1}

# ── Games players add on /play/ (matches.source = 'player') — decided 14 Dec 2026 ──
# Every set moves the rating by a step for its margin (1 game 0.01, 2-3 games 0.04, 4 games 0.06,
# 5-6 games 0.08; a super tie-break's margin counts 6/10), times an upset factor 0.5-1.5 from the two
# teams' average ratings: underdogs who win gain more, favourites who win gain less, favourites who
# lose drop more. Winners up, losers down. Capped at 0.10 a set.
# New players (no rating yet) start at the average of the rated players in their first game and
# move 2.5x as fast (cap 0.25 a set) for their first 5 games.
STEPS = ((1, .01), (3, .04), (4, .06))
NEW_GAMES, NEW_SPEED = 5, 2.5


def set_step(a, b):
    m = abs(a - b)
    if max(a, b) >= 8:                       # super tie-break to 10
        m = round(m * .6)
    if m == 0:
        return 0
    return next((s for lim, s in STEPS if m <= lim), .08)


def set_change(team, opp, a, b, new=False):
    """Rating change for one set won a-b by a team rated `team` against a team rated `opp`."""
    step = set_step(a, b)
    if not step:
        return 0
    e = 1 / (1 + 10 ** (opp - team))          # chance the team was expected to have
    f = min(1.5, max(.5, 2 * (1 - e) if a > b else 2 * e))
    d = min(step * f * (NEW_SPEED if new else 1), .25 if new else .10)
    return d if a > b else -d


def parse_sets(scores):
    out = []
    for x in str(scores or "").replace(",", " ").split():
        p = x.split("-")
        if len(p) == 2 and p[0].strip().isdigit() and p[1].strip().isdigit():
            out.append((int(p[0]), int(p[1])))
    return out


def player_games(out, matches, known):
    """Replays the added games in date order on top of the ratings `out` already has. Returns
    {(venue, name key): (start or None, total change)} — start is set for players who had no rating."""
    rows = sorted((m for m in matches if m.get("source") == "player" and m.get("type") == "Personal"),
                  key=lambda m: (str(m.get("date") or ""), str(m.get("notes") or ""), str(m.get("match_id") or "")))
    cur = {(v, key(r["Name"])): r["Rating"] for v, t in out.items() for r in t if (v, key(r["Name"])) in known}
    orig, start, total, games = dict(cur), {}, {}, {}

    def rating(name, v):
        k = key(name)
        if (v, k) in cur:
            return cur[(v, k)]
        return next((x for (vv, kk), x in cur.items() if kk == k), None)

    group = {}
    for m in rows:
        group.setdefault((str(m.get("date")), str(m.get("notes") or m.get("match_id"))), []).append(m)
    for g in group.values():
        # New players get their start from the rated players in this game.
        for m in g:
            v, k = m["venue"], key(m["player_name"])
            if rating(m["player_name"], v) is None:
                rated = [x for x in (rating(n, v) for n in (m.get("partner"), m.get("opp1"), m.get("opp2")) if n) if x is not None]
                cur[(v, k)] = start[(v, k)] = round(sum(rated) / len(rated), 2) if rated else 3.0
        snap = dict(cur)
        for m in g:
            v, k = m["venue"], key(m["player_name"])
            me = snap[(v, k)]
            look = lambda n: (rating(n, v) if n else None)
            mate = look(m.get("partner"))
            opps = [x for x in (look(m.get("opp1")), look(m.get("opp2"))) if x is not None]
            team = (me + mate) / 2 if mate is not None else me
            opp = sum(opps) / len(opps) if opps else team
            new = (v, k) in start and games.get((v, k), 0) < NEW_GAMES
            d = sum(set_change(team, opp, a, b, new) for a, b in parse_sets(m.get("scores")))
            total[(v, k)] = total.get((v, k), 0) + d
            games[(v, k)] = games.get((v, k), 0) + 1
        for (v, k), d in total.items():
            base = start.get((v, k), orig.get((v, k)))
            cur[(v, k)] = min(4.9, max(1.0, base + d))
    return {vk: (start.get(vk), d) for vk, d in total.items()}


def key(name):
    return str(name or "").strip().casefold()


def xround(x, places):
    """Sheets ROUND: halves away from zero."""
    q = Decimal(1).scaleb(-places)
    d = Decimal(repr(x)).quantize(q, rounding=ROUND_HALF_UP) if x >= 0 else -Decimal(repr(-x)).quantize(q, rounding=ROUND_HALF_UP)
    return float(d)


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def match_score(m):
    """BP_match column O (Score) for one row, when it wasn't stored."""
    t, rank, result = m.get("type"), m.get("rank"), m.get("result")
    rk = num(rank)
    if t == "Americano":
        if str(rank).strip().upper() == "NS":
            return -2
        if rank in (None, ""):
            return None
        return AMERICANO_POINTS.get(int(rk), 1) if rk is not None and rk == int(rk) else 1
    if t == "Tournament":
        return {"Final": 5, "Semi": 3, "Group": 1}.get(m.get("stage") or "", 0) if result == "W" else 0
    if t == "Personal":
        if str(rank).strip().upper() == "NS":
            return -2
        if rank not in (None, ""):
            return AMERICANO_POINTS.get(int(rk), 1) if rk is not None and rk == int(rk) else 1
        return num(m.get("points_for")) or 0
    return None


def _sum(xs):
    return sum(x for x in xs if x is not None)


def compute(matches, adjustments, inputs, bonus, order):
    # Index matches by (venue, type, name).
    by = {}
    for m in matches:
        s = m.get("score")
        m = dict(m, score=num(s) if s not in (None, "") else match_score(m))
        by.setdefault((m["venue"], m["type"], key(m["player_name"])), []).append(m)
    rows_of = lambda venues, t, k: [m for v in venues for m in by.get((v, t, k), [])]

    adj = {}
    for a in adjustments:
        if not a.get("name"):
            continue
        tot = adj.setdefault((a["event"], key(a["name"])), {})
        for f in ("am_pts", "am_mp", "tm_pts", "tm_mp", "tm_w", "tm_l", "tm_f", "tm_a", "score", "wr_bonus"):
            tot[f] = tot.get(f, 0) + (num(a.get(f)) or 0)

    out, known = {}, set()
    for v, R in VENUES.items():
        # Who is listed: everyone who played here (first-appearance order), then
        # ADJUSTMENTS players for this venue who never played here.
        names, seen = [], set()
        for n in order.get(v, []):
            if key(n) not in seen:
                seen.add(key(n)); names.append(n)
        for a in adjustments:
            if a.get("event") == v and a.get("name") and key(a["name"]) not in seen:
                seen.add(key(a["name"])); names.append(a["name"])

        table = []
        for name in names:
            k = key(name)
            A = adj.get((v, k), {})
            am = rows_of(R["count_from"], "Americano", k)
            tm = rows_of(R["count_from"], "Tournament", k)
            am_mp = len(am) + A.get("am_mp", 0)
            am_score = _sum(m["score"] for m in am) + A.get("am_pts", 0)
            tm_mp = len(tm) + A.get("tm_mp", 0)
            tm_w = sum(1 for m in tm if m.get("result") == "W") + A.get("tm_w", 0)
            tm_l = sum(1 for m in tm if m.get("result") == "L") + A.get("tm_l", 0)
            tm_f = _sum(num(m.get("points_for")) for m in tm) + A.get("tm_f", 0)
            tm_a = _sum(num(m.get("points_against")) for m in tm) + A.get("tm_a", 0)
            tm_score = _sum(m["score"] for m in tm) + A.get("tm_pts", 0)
            pers = [m for m in rows_of(R["personal_from"], "Personal", k) if m.get("source") != "player"]
            pers_score = _sum(m["score"] for m in pers)

            score = tm_score * 3 + am_score * 1.5 + pers_score + A.get("score", 0)
            played = len(am) + tm_mp
            ranks = [num(m.get("rank")) for m in am]
            pos = [r for r in ranks if r is not None and r > 0]
            win_rate = (_sum(ranks) / len(pos)) if pos else 0
            inp = inputs.get((v, k), {})
            initial = num(inp.get("initial_r")) or 0
            manual = num(inp.get("manual_bonus")) or 0
            match_r = 2.5 + 1.9 * (1 - math.exp(-score / 50))
            h = next((w for lim, w in R["initial_weight"] if played <= lim), R["initial_weight_after"])
            weighted = initial * h + match_r * (1 - h)
            if num(inp.get("weighted_override")) is not None:      # typed over the formula in the sheet
                weighted = num(inp["weighted_override"])
            semi_r = R["semi_base"] + 1.9 * (1 - math.exp(-weighted / 30))
            m_bonus = xround(played * R["matches_bonus"], 3)
            wr_bonus = (0 if played == 0 or not win_rate else xround(min(0.3, played * 0.01 / win_rate ** 2), 3)) + A.get("wr_bonus", 0)
            t_bonus = xround(tm_w * 0.008, 3) if R["round_tournament_bonus"] else tm_w * 0.008
            comp = sum(bonus.get(k, {}).get(b, 0) or 0 for b in R["bonus_from"])
            rating = xround(min(4.9, semi_r + m_bonus + wr_bonus + t_bonus + manual + comp), 2)
            table.append({
                "Name": name, "Score": score, "Rating": rating, "Semi R": semi_r, "Match R": match_r,
                "Weighted sum": weighted, "Initial R": inp.get("initial_r"), "Matches played": played,
                "Win rate": win_rate, "Tournament wins": tm_w, "matches bonus": m_bonus,
                "win rate bonus": wr_bonus, "Tournament bonus": t_bonus,
                "Verified": played >= 3 or tm_mp > 0, "Manual bonus": inp.get("manual_bonus"),
                "americano": {"MP": am_mp, "Score": am_score},
                "tournament": {"MP": tm_mp, "Won": tm_w, "Loss": tm_l, "F Pts": tm_f, "A Pts": tm_a, "Score": tm_score},
                "personal": {"MP": len([m for m in by.get((v, "Personal", k), [])]),
                             "Score": _sum(m["score"] for m in by.get((v, "Personal", k), []))},
                "Added games": 0,
            })
            if played or pers or tm_mp or initial or A:
                known.add((v, k))
        out[v] = table
    for (v, k), (st, d) in player_games(out, matches, known).items():
        for r in out[v]:
            if key(r["Name"]) == k:
                base = st if st is not None else r["Rating"]
                r["Added games"] = round(d, 3)
                r["Rating"] = xround(min(4.9, max(1.0, base + d)), 2)
    for table in out.values():
        for r in table:   # Ranking: by rating, ties by score
            r["Ranking"] = 1 + sum(1 for o in table if o["Rating"] > r["Rating"]) + \
                           sum(1 for o in table if o["Rating"] == r["Rating"] and o["Score"] > r["Score"])
    return out


# ── Reliability (0-100): how sure we are of a rating. Never changes the rating itself — decided 28 Dec 2026 ──
# Each result is compared with what the ratings before that day expected. Close → up; far off → down, by half
# as much when the player did better than expected. Results against reliable players count for more.
def reliability(matches, adjustments, inputs, order):
    """{name key: 5-100} for everyone with an americano (4+ ranked), tournament match or added game."""
    days = {}
    for m in matches:
        if m["type"] == "Personal" and m.get("source") != "player":
            continue
        days.setdefault(str(m.get("date") or ""), {}).setdefault((m["type"] != "Americano", m["venue"], str(m.get("match_id"))), []).append(m)
    rel = {}
    for day in sorted(days):
        before = compute([m for m in matches if str(m.get("date") or "") < day], adjustments, inputs, {}, order)
        rated = {(v, key(r["Name"])): r["Rating"] for v, t in before.items() for r in t
                 if r["Matches played"] or r["Added games"] or num(r["Initial R"])}
        for (_, v, _id), group in sorted(days[day].items()):
            was = dict(rel)
            trust = lambda ks: .5 + .5 * sum(was.get(k, 0) for k in ks) / max(1, len(ks))
            if group[0]["type"] == "Americano":
                rank = {key(m["player_name"]): num(m.get("rank")) for m in group if (num(m.get("rank")) or 0) > 0}
                if len(rank) < 4:
                    continue
                got = [rated[(v, k)] for k in rank if (v, k) in rated]
                r = {k: rated.get((v, k), sum(got) / len(got) if got else 3.0) for k in rank}   # unknown: the match's average
                for k in rank:
                    o = [j for j in rank if j != k]
                    seed = sum((r[j] > r[k]) + (r[j] == r[k]) / 2 for j in o)
                    finish = sum((rank[j] < rank[k]) + (rank[j] == rank[k]) / 2 for j in o)
                    off, a, w = abs(seed - finish) / len(o), was.get(k, 0), .35 * trust(o)
                    rel[k] = a + w * (1 - a) * (1 - 2 * off) if off <= .5 else a - w * a * (2 * off - 1) * (.5 if finish < seed else 1)
            else:
                for m in group:
                    if m.get("result") not in ("W", "L"):
                        continue
                    k, opp = key(m["player_name"]), [key(m[c]) for c in ("opp1", "opp2") if m.get(c)]
                    avg = lambda ks: (lambda x: sum(x) / len(x) if x else None)([rated[(v, j)] for j in ks if (v, j) in rated])
                    us, them, won = avg([k, key(m.get("partner"))]), avg(opp), m["result"] == "W"
                    e = .5 if us is None or them is None else 1 / (1 + 10 ** (them - us))
                    a, w = rel.get(k, 0), .12 * trust(opp)
                    rel[k] = a + w * (1 - a) if abs(won - e) <= .6 else a - w * a * (.5 if won else 1)
    return {k: max(5, round(100 * x)) for k, x in rel.items()}
