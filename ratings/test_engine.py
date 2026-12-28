"""Ratings for games players add on /play/ (engine.player_games and its pieces).
Run: python3 -m unittest ratings/test_engine.py   (standard library only, no network)"""
import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import set_step, set_change, parse_sets, player_games, reliability, NEW_GAMES


class SetStep(unittest.TestCase):
    def test_margin_table(self):
        # 1 game 0.01 · 2-3 0.04 · 4 0.06 · 5-6 0.08
        for (a, b), step in {(7, 6): .01, (6, 4): .04, (6, 3): .04, (6, 2): .06, (6, 1): .08, (6, 0): .08}.items():
            self.assertEqual(set_step(a, b), step, f"{a}-{b}")

    def test_order_does_not_matter(self):
        self.assertEqual(set_step(2, 6), set_step(6, 2))

    def test_super_tiebreak_counts_six_tenths(self):
        self.assertEqual(set_step(10, 8), .01)   # 2 × 0.6 → 1
        self.assertEqual(set_step(10, 5), .04)   # 5 × 0.6 → 3
        self.assertEqual(set_step(10, 0), .08)   # 10 × 0.6 → 6

    def test_level_set_moves_nothing(self):
        self.assertEqual(set_step(6, 6), 0)
        self.assertEqual(set_change(3.0, 3.0, 6, 6), 0)


class SetChange(unittest.TestCase):
    def test_winners_up_losers_down_equal_teams(self):
        self.assertAlmostEqual(set_change(3.0, 3.0, 6, 4), .04)
        self.assertAlmostEqual(set_change(3.0, 3.0, 4, 6), -.04)

    def test_upset_factor_between_half_and_one_and_half(self):
        under = set_change(2.5, 3.5, 6, 4)        # underdog wins
        fav = set_change(3.5, 2.5, 6, 4)          # favourite wins
        self.assertAlmostEqual(under, .04 * 1.5)
        self.assertAlmostEqual(fav, .04 * .5)
        self.assertAlmostEqual(set_change(3.5, 2.5, 4, 6), -.04 * 1.5)   # favourite loses: drops more

    def test_cap_a_set(self):
        for t, o in ((1.0, 7.0), (7.0, 1.0), (3, 3)):
            self.assertLessEqual(abs(set_change(t, o, 6, 0)), .10 + 1e-12)
            self.assertLessEqual(abs(set_change(t, o, 6, 0, new=True)), .25 + 1e-12)

    def test_new_players_move_faster(self):
        self.assertAlmostEqual(set_change(3, 3, 6, 4, new=True), .04 * 2.5)


class ParseSets(unittest.TestCase):
    def test_formats(self):
        self.assertEqual(parse_sets("6-4 4-6 10-8"), [(6, 4), (4, 6), (10, 8)])
        self.assertEqual(parse_sets("6-4, 7-5"), [(6, 4), (7, 5)])
        self.assertEqual(parse_sets(" 6 - 3 "), [])      # spaced dashes aren't a set
        self.assertEqual(parse_sets(None), [])
        self.assertEqual(parse_sets("abc 6-x 6-2"), [(6, 2)])


def rows(date, gid, a, b, scores, venue="BP"):
    """The 4 Personal rows run.py makes for one added game: a beat b with `scores` (from a's side)."""
    flip = " ".join("-".join(reversed(s.split("-"))) for s in scores.split())
    out = []
    for me, mate, opp, sc in ((a[0], a[1], b, scores), (a[1], a[0], b, scores), (b[0], b[1], a, flip), (b[1], b[0], a, flip)):
        out.append({"source": "player", "type": "Personal", "venue": venue, "date": date, "notes": gid, "match_id": gid,
                    "player_name": me, "partner": mate, "opp1": opp[0], "opp2": opp[1], "scores": sc})
    return out


def board(**r):
    return {"BP": [{"Name": n, "Rating": x} for n, x in r.items()]}


class PlayerGames(unittest.TestCase):
    def known(self, out):
        from engine import key
        return {(v, key(r["Name"])) for v, t in out.items() for r in t}

    def test_equal_teams_win_6_4_6_4(self):
        out = board(A=3.0, B=3.0, C=3.0, D=3.0)
        res = player_games(out, rows("2026-12-14", "g1", ("A", "B"), ("C", "D"), "6-4 6-4"), self.known(out))
        self.assertAlmostEqual(res[("BP", "a")][1], .08)
        self.assertAlmostEqual(res[("BP", "c")][1], -.08)
        self.assertIsNone(res[("BP", "a")][0])          # A already had a rating

    def test_zero_sum_for_equal_teams(self):
        out = board(A=3.0, B=3.0, C=3.0, D=3.0)
        res = player_games(out, rows("2026-12-14", "g1", ("A", "B"), ("C", "D"), "6-2 3-6 10-7"), self.known(out))
        self.assertAlmostEqual(sum(d for _, d in res.values()), 0)

    def test_new_player_starts_at_average_of_rated_players(self):
        out = board(A=3.2, C=3.0, D=2.8)
        res = player_games(out, rows("2026-12-14", "g1", ("A", "New Guy"), ("C", "D"), "6-4"), self.known(out))
        start, d = res[("BP", "new guy")]
        self.assertEqual(start, round((3.2 + 3.0 + 2.8) / 3, 2))
        self.assertGreater(d, 0)

    def test_new_player_moves_faster_only_for_first_games(self):
        out = board(A=3.0, C=3.0, D=3.0)
        games = []
        for i in range(NEW_GAMES + 2):
            games += rows(f"2026-12-{10 + i:02d}", f"g{i}", ("A", "N"), ("C", "D"), "6-4")
        res = player_games(out, games, self.known(out))
        # N won every game with A; N moves 2.5x for the first NEW_GAMES, so gains more than A overall
        self.assertGreater(res[("BP", "n")][1], res[("BP", "a")][1])

    def test_ratings_stay_within_1_and_4_9(self):
        out = board(A=4.85, B=4.85, C=1.05, D=1.05)
        games = []
        for i in range(20):
            games += rows(f"2026-11-{i + 1:02d}", f"g{i}", ("C", "D"), ("A", "B"), "6-0 6-0")
        res = player_games(out, games, self.known(out))
        # the replay clamps the running rating; total change can't take anyone outside 1.0–4.9
        self.assertGreaterEqual(4.85 + res[("BP", "a")][1], 1.0 - 1e-9)
        self.assertLessEqual(1.05 + res[("BP", "c")][1], 4.9 + 1e-9)

    def test_only_player_added_personal_games_count(self):
        out = board(A=3.0, B=3.0, C=3.0, D=3.0)
        g = rows("2026-12-14", "g1", ("A", "B"), ("C", "D"), "6-0")
        for r in g:
            r["source"] = "sheet-import"
        self.assertEqual(player_games(out, g, self.known(out)), {})


class Reliability(unittest.TestCase):
    """Four players seeded 1-4; one americano a day."""
    inputs = {("BP", n): {"initial_r": 9 - 2 * i} for i, n in enumerate("abcd")}

    def play(self, *days):
        ms = [dict(venue="BP", type="Americano", match_id=f"BPAM{i}", date=f"2026-12-{i + 1:02}", player_name=n, rank=str(r + 1), source="founder")
              for i, order in enumerate(days) for r, n in enumerate(order)]
        return reliability(ms, [], self.inputs, {"BP": list("abcd")})

    def test_expected_finishes_raise_it(self):
        one, five = self.play("abcd"), self.play(*["abcd"] * 5)
        self.assertGreater(five["a"], one["a"])
        self.assertGreater(one["a"], 5)

    def test_far_from_seed_lowers_it_less_when_better(self):
        up = self.play(*["abcd"] * 5)
        after = self.play(*["abcd"] * 5, "dbca")      # 1st seed comes last, 4th seed wins
        self.assertLess(after["a"], up["a"])
        self.assertLess(after["d"], up["d"])
        self.assertGreater(up["a"] - after["a"], up["d"] - after["d"])

    def test_stays_in_range(self):
        for x in self.play(*["abcd", "dcba"] * 15).values():
            self.assertTrue(5 <= x <= 100)

    def test_small_or_old_personal_games_do_not_count(self):
        self.assertEqual(self.play("abc"), {})
        self.assertEqual(reliability([dict(venue="FS", type="Personal", match_id="FSPM001", date=None, player_name="a", result="W", source="sheet-import")], [], {}, {}), {})


if __name__ == "__main__":
    unittest.main()
