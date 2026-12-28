"""DPC ratings job — run by GitHub Actions (.github/workflows/ratings.yml) when the sheet asks.

1. Reads the sheet's inputs (rating_state 'input') and every match (matches) from Supabase.
2. Works out Score / Result for new matches and stores them on the match rows.
3. Computes every rating tab with engine.py and stores them as rating_state 'output',
   which the Ratings API Apps Script pastes into the sheet and syncs to the website.

Needs SUPABASE_URL and SUPABASE_SERVICE_KEY. Standard library only.
"""
import datetime, json, os, sys, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import VENUES, compute, key, match_score, num, reliability

FINAL = ["Name", "Contact Number", "Score", "Rating", "Semi R", "Match R", "Weighted sum", "Initial R", "Matches played",
         "Win rate", "Tournament wins", "matches bonus", "win rate bonus", "Tournament bonus", "Ranking", "Verified", "Manual bonus",
         "Added games", "Reliability"]
SUB = {"Americano": ("americano", ["MP", "Score"]),
       "tournament": ("tournament", ["MP", "Won", "Loss", "F Pts", "A Pts", "Score"]),
       "personal": ("personal", ["MP", "Score"])}


def blank(v):
    return "" if v is None else v


def import_order(m):
    """Sheet rows keep their sheet order; later matches follow in the order they were added."""
    if m.get("source") == "sheet-import" and m.get("import_key"):
        return (0, int(str(m["import_key"]).split("!")[-1]), m["id"])
    return (1, 0, m["id"])


def fill_in(m):
    """Score / Result the sheet's formulas used to work out. Returns the changes, or {}."""
    change = {}
    if m.get("result") in (None, "") and m.get("type") != "Americano":
        pf, pa = num(m.get("points_for")), num(m.get("points_against"))
        if pf is not None and pa is not None:
            change["result"] = "W" if pf > pa else "L" if pf < pa else "D"
    if m.get("score") is None:
        s = match_score(dict(m, **change))
        if s is not None:
            change["score"] = s
    return change


def build(state, matches):
    """state + matches → (tabs, changes). tabs: {tab name: [header, *rows]}; changes: {match id: {...}}."""
    changes = {}
    for m in matches:
        c = fill_in(m)
        if c:
            changes[m["id"]] = c
            m.update(c)
    order = {}
    for m in sorted(matches, key=import_order):
        order.setdefault(m["venue"], []).append(m["player_name"])
    inputs = {(i["venue"], key(i["name"])): i for i in state.get("inputs", [])}
    # No Initial R in Inputs → the player's Self Rating from Player_ID (new players need no Inputs row).
    for p in state.get("players", []):
        s = num(p.get("self"))
        if s is not None:
            for v in VENUES:
                i = inputs.get((v, key(p["name"])), {})
                if num(i.get("initial_r")) is None:
                    inputs[(v, key(p["name"]))] = dict(i, initial_r=s)
    # No rating at all → engine.player_games starts them from the rated players in their first added game
    # (replaces the old player_seeds, which used one player's rating).
    bonus = {}
    for b in state.get("bonus", []):
        t = bonus.setdefault(key(b["name"]), {})
        for v in VENUES:
            t[v] = t.get(v, 0) + (num(b.get(v)) or 0)        # SUMIF adds duplicate rows
    phone = {}
    for p in state.get("players", []):
        phone.setdefault(key(p["name"]), str(p.get("phone") or ""))

    out = compute(matches, state.get("adjustments", []), inputs, bonus, order)
    rel = reliability(matches, state.get("adjustments", []), inputs, order)
    tabs = {}
    for v, table in out.items():
        for r in table:
            r["Reliability"] = rel.get(key(r["Name"]))
        tabs[v + "_final"] = [FINAL] + [[blank(r["Name"]), phone.get(key(r["Name"]), "")] +
                                        [blank(r[c]) for c in FINAL[2:]] for r in table]
        for suffix, (field, cols) in SUB.items():
            if suffix == "personal" and v != "FS":
                continue
            tabs[v + "_" + suffix] = [["Name", "Contact Number"] + cols] + \
                [[r["Name"], phone.get(key(r["Name"]), "")] + [r[field][c] for c in cols] for r in table]
    return tabs, changes


# ── Supabase ──
URL, KEY = os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SERVICE_KEY", "")


def sb(method, path, body=None, prefer=None):
    h = {"apikey": KEY, "Authorization": "Bearer " + KEY, "Content-Type": "application/json"}
    if prefer:
        h["Prefer"] = prefer
    req = urllib.request.Request(URL + "/rest/v1/" + path, method=method, headers=h,
                                 data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(req, timeout=60) as r:
        t = r.read()
        return json.loads(t) if t else None


def all_matches():
    rows, page = [], 0
    while True:
        got = sb("GET", f"matches?select=*&deleted=is.false&order=id.asc&offset={page * 1000}&limit=1000")
        rows += got
        if len(got) < 1000:
            return rows
        page += 1


def save_output(payload):
    sb("POST", "rating_state", [{"kind": "output", "payload": payload, "updated_at": datetime.datetime.utcnow().isoformat() + "Z"}],
       prefer="resolution=merge-duplicates,return=minimal")


def main():
    state = sb("GET", "rating_state?kind=eq.input&select=payload")[0]["payload"]
    rid = state.get("request_id")
    try:
        try:   # player-added games nobody answered in 24h count now (supabase/player-games.sql)
            n = sb("POST", "rpc/player_games_tick", {})
            if n:
                print(f"{n} player game(s) counted after 24h without an answer")
        except Exception:
            pass
        matches = all_matches()
        try:
            state["seeds"] = sb("GET", "player_seeds?select=name_key,venue,seed")
        except Exception:   # player-games.sql not run yet
            state["seeds"] = []
        tabs, changes = build(state, matches)
        for mid, c in changes.items():
            sb("PATCH", f"matches?id=eq.{mid}", dict(c, updated_at=datetime.datetime.utcnow().isoformat() + "Z"), prefer="return=minimal")
        save_output({"request_id": rid, "computed_at": datetime.datetime.utcnow().isoformat() + "Z", "tabs": tabs,
                     "matches": len(matches), "filled_in": len(changes)})
        print(f"Done: {len(matches)} matches, {len(changes)} scores filled in, request {rid}")
    except Exception as e:
        save_output({"request_id": rid, "error": f"{type(e).__name__}: {e}"})
        raise


if __name__ == "__main__":
    main()
