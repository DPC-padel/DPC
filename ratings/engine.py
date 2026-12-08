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

    out = {}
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
            pers = rows_of(R["personal_from"], "Personal", k)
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
            })
        for r in table:   # Ranking: by rating, ties by score
            r["Ranking"] = 1 + sum(1 for o in table if o["Rating"] > r["Rating"]) + \
                           sum(1 for o in table if o["Rating"] == r["Rating"] and o["Score"] > r["Score"])
        out[v] = table
    return out
