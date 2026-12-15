// Leaderboard: Girls filter, ranking, qualification gate, display helpers.
import { readFileSync } from "node:fs";
import { ROOT, loadFns, suite, test, ok, eq } from "./lib/harness.mjs";

const L = loadFns("leaderboard/script.js",
  ["isGirl", "rankGirls", "qualifyByMatches", "addClusterRanks", "compareByScore", "initials", "avColor"],
  'var MIN_MATCHES = 2; var AV_COLORS = ["#9d7bc9","#5b6472","#2f8f83","#c1614f","#3f9d7f","#7c6fc9","#b1793f","#4f7cc1","#a85a86","#3d8f8f"];');

suite("Leaderboard · isGirl (sheet boolean column)");

test("accepts the truthy spellings the sheet produces", () => {
  for (const v of [true, "TRUE", "true", "True", " true ", "yes", "YES", "1", 1, "y", "Y"])
    ok(L.isGirl({ Girls: v }), `expected true for ${JSON.stringify(v)}`);
});

test("rejects falsey / blank / absent values", () => {
  for (const v of [false, "FALSE", "false", "", "  ", "no", "0", 0, null, undefined])
    ok(!L.isGirl({ Girls: v }), `expected false for ${JSON.stringify(v)}`);
  ok(!L.isGirl({}), "row with no Girls column should not be a girl");
});

test("reads any of the column-name casings", () => {
  for (const k of ["Girls", "girls", "GIRLS", "Girl", "girl"])
    ok(L.isGirl({ [k]: "TRUE" }), `column ${k} not recognised`);
});

suite("Leaderboard · rankGirls (merge boards, dedupe, re-rank)");

const g = (name, rating, score) => ({ name, rating, score });

test("sorts by rating desc, then score, then name", () => {
  const out = L.rankGirls([g("Bea", 2.1, 10), g("Ana", 3.0, 5), g("Cara", 2.1, 20)]);
  eq(out.map(p => p.name), ["Ana", "Cara", "Bea"]);
  eq(out.map(p => p.rank), [1, 2, 3]);
});

test("dedupes the same player across boards, keeping the stronger entry", () => {
  const out = L.rankGirls([g("Ana", 2.0, 10), g("Ana", 3.0, 4)]);
  eq(out.length, 1);
  eq(out[0].rating, 3.0);
});

test("dedupe is case-insensitive on name", () => {
  const out = L.rankGirls([g("ana sharma", 2.0, 10), g("Ana Sharma", 2.5, 1)]);
  eq(out.length, 1, "same person listed twice");
  eq(out[0].rating, 2.5);
});

test("on equal rating keeps the higher score", () => {
  const out = L.rankGirls([g("Ana", 2.0, 5), g("Ana", 2.0, 50)]);
  eq(out[0].score, 50);
});

test("ranks are 1..N with no gaps", () => {
  const out = L.rankGirls([g("A", 3, 1), g("B", 2, 1), g("C", 1, 1)]);
  eq(out.map(p => p.rank), [1, 2, 3]);
});

test("empty input gives an empty board, not a crash", () => eq(L.rankGirls([]), []));

suite("Leaderboard · qualifyByMatches (min-games gate)");

const p = (name, matches) => ({ name, matches });

test("drops players below the threshold and renumbers", () => {
  const out = L.qualifyByMatches([p("A", 5), p("B", 1), p("C", 2)]);
  eq(out.map(x => x.name), ["A", "C"]);
  eq(out.map(x => x.rank), [1, 2]);
});

test("min=0 keeps everyone (the Girls board case)", () => {
  const out = L.qualifyByMatches([p("A", 0), p("B", 1)], 0);
  eq(out.length, 2);
  eq(out.map(x => x.rank), [1, 2]);
});

test("missing/garbage match counts are treated as 0", () => {
  eq(L.qualifyByMatches([p("A", undefined), p("B", null), p("C", "abc")]).length, 0);
});

test("string match counts from the sheet still qualify", () => {
  eq(L.qualifyByMatches([p("A", "5")]).length, 1);
});

suite("Leaderboard · addClusterRanks (ties share a rank)");

test("equal scores share a rank, next distinct score jumps", () => {
  const out = L.addClusterRanks([{ score: 50 }, { score: 50 }, { score: 40 }]);
  eq(out.map(x => x.rank), [1, 1, 3]);
});

test("all-distinct scores rank 1..N", () => {
  eq(L.addClusterRanks([{ score: 9 }, { score: 8 }, { score: 7 }]).map(x => x.rank), [1, 2, 3]);
});

suite("Leaderboard · compareByScore");

test("score desc, then matches desc, then name asc", () => {
  const rows = [
    { name: "B", score: 10, matches: 3 },
    { name: "A", score: 10, matches: 3 },
    { name: "C", score: 10, matches: 9 },
    { name: "D", score: 20, matches: 1 },
  ].sort(L.compareByScore);
  eq(rows.map(r => r.name), ["D", "C", "A", "B"]);
});

suite("Leaderboard · display helpers");

test("initials handle one, two and many names", () => {
  eq(L.initials("Karan Sehgal"), "KS");
  eq(L.initials("Gobind"), "GO");
  eq(L.initials("  Prannay   Merchant  "), "PM");
  eq(L.initials("Ana Maria Sharma"), "AS");
});

test("initials never crash on empty input", () => {
  for (const v of ["", "   ", null, undefined]) eq(L.initials(v), "?", `failed for ${JSON.stringify(v)}`);
});

test("avatar colour is deterministic and always a real colour", () => {
  eq(L.avColor("Karan Sehgal"), L.avColor("Karan Sehgal"));
  for (const n of ["", null, "A", "a very long player name here"])
    ok(/^#[0-9a-f]{6}$/i.test(L.avColor(n)), `bad colour for ${JSON.stringify(n)}`);
});

// ── sheet rows → board rows ──────────────────────────────
const N = loadFns("leaderboard/script.js", ["toNumber", "toDecimal", "isVerified", "compareByScore", "addClusterRanks",
  "normalizeOverallRankings", "normalizeNoidaRankings", "normalizeAmericanoRankings", "normalizeTournamentRankings", "pickFirstServeRankingRows"]);

suite("Leaderboard · reading sheet values");

test("whole numbers and ratings", () => {
  eq([N.toNumber("12"), N.toNumber("3.7"), N.toNumber("abc"), N.toNumber(undefined)], [12, 3, 0, 0]);
  eq([N.toDecimal("3.33"), N.toDecimal("")], [3.33, 0]);
});
test("Verified accepts the sheet's TRUE in any case", () => {
  ok(N.isVerified({ Verified: "TRUE" }) && N.isVerified({ verified: true }) && N.isVerified({ Verified: " true " }));
  ok(!N.isVerified({ Verified: "FALSE" }) && !N.isVerified({}));
});

suite("Leaderboard · board rows");

test("overall: drops blank and #N/A rows, sorts by rank, reads rating and matches", () => {
  const out = N.normalizeOverallRankings([
    { ID: 2, Name: "B", Score: "10", Rating: "3.1", Ranking: 2, "Matches played": 4 },
    { ID: 1, Name: "A", Score: "12", Rating: "3.3", Ranking: 1, "Matches played": "6", Verified: "TRUE" },
    { ID: 3, Name: "", Ranking: 3 },
    { ID: 4, Name: "#N/A", Ranking: 4 },
  ]);
  eq(out.map((p) => [p.name, p.rank, p.rating, p.matches, p.verified]), [["A", 1, 3.3, 6, true], ["B", 2, 3.1, 4, false]]);
});
test("Americano: highest score first, ties share a rank", () => {
  const out = N.normalizeAmericanoRankings([{ "Player Name": "C", Score: 5, MP: 1 }, { "Player Name": "A", Score: 9, MP: 2 }, { "Player Name": "B", Score: 9, MP: 2 }]);
  eq(out.map((p) => [p.name, p.rank]), [["A", 1], ["B", 1], ["C", 3]]);
});
test("tournament: score first, then wins", () => {
  const out = N.normalizeTournamentRankings([{ "Player Name": "A", Score: 10, won: 1, MP: 3 }, { "Player Name": "B", Score: 10, won: 2, MP: 3 }]);
  eq(out.map((p) => p.name), ["B", "A"]);
});
test("Noida: the sheet's ranking when every row has one, else score", () => {
  eq(N.normalizeNoidaRankings([{ playerName: "B", ranking: 2, score: 50 }, { playerName: "A", ranking: 1, score: 10 }]).map((p) => p.name), ["A", "B"]);
  eq(N.normalizeNoidaRankings([{ playerName: "B", score: 5 }, { playerName: "A", score: 9 }]).map((p) => p.name), ["A", "B"]);
});
test("First Serve overall rows: the 'rankings' key, else any array with name, rating and score", () => {
  const rows = [{ Name: "A", Rating: 3, Score: 1 }];
  eq(N.pickFirstServeRankingRows({ rankings: rows, firstServe: [] }), rows);
  eq(N.pickFirstServeRankingRows({ someSheet: rows }), rows);
  eq(N.pickFirstServeRankingRows({ firstServe: rows, pmMatchScores: rows, tournamentScores: rows }), []);
  eq(N.pickFirstServeRankingRows({}), []);
});

suite("Leaderboard · failures are reported");

test("every board reports a failed load", () => {
  const js = readFileSync(ROOT + "leaderboard/script.js", "utf8");
  for (const b of ["First Serve", "Match Point", "Noida", "Girls"])
    ok(js.includes(`window.DPC?.report("Leaderboard: ${b}"`), `${b} failures aren't reported`);
  // Break Point and Net Positive share loadVenuePage, which reports with the board's label.
  ok(js.includes('window.DPC?.report("Leaderboard: " + label') || js.includes("window.DPC?.report(`Leaderboard: ${label}`"), "shared venue page doesn't report failures");
  for (const b of ["Break Point", "Net Positive"]) ok(js.includes(`"${b}")`) && js.includes("loadVenuePage(isManualRefresh"), `${b} doesn't use the shared loader`);
});

// The rule's numbers come from the script itself, so these tests follow a deliberate change to them.
const gs = readFileSync(ROOT + "leaderboard/ratings-api.gs", "utf8");
const K = gs.match(/^const BONUS_PER_PLACE = .*$/m)[0];
const B = loadFns("leaderboard/ratings-api.gs", ["fieldBonus_"], K.replace(/^const /, "var "));
const C = new Function(K + "; return { BONUS_PER_PLACE, PENALTY_PER_PLACE, MATCH_CAP, BONUS_MIN_FIELD };")();
const fld = (...rs) => rs.map(([phone, rating, rank]) => ({ phone, rating, rank }));
const by = list => Object.fromEntries(list.map(x => [x.phone, x]));
const near = (a, b) => Math.abs(a - b) < 1e-9;
const capped = x => Math.round(Math.max(-C.MATCH_CAP, Math.min(C.MATCH_CAP, x)) * 1000) / 1000;

suite("Ratings API · beat-the-field bonus");

test("above your seed gains per place, at your seed nothing, below it loses (within the match cap)", () => {
  // seeds by rating: a1 b2 c3 d4 e5 f6 g7 h8
  const got = by(B.fieldBonus_(fld(["a", 3.1, 1], ["b", 2.9, 2], ["c", 2.8, 4], ["d", 2.7, 5],
                                   ["e", 2.6, 6], ["f", 2.5, 8], ["g", 2.4, 3], ["h", 2.2, 7])));
  eq([got.g.seed, got.g.finish], [7, 3]);
  ok(near(got.g.change, capped(4 * C.BONUS_PER_PLACE)), "seed 7 finishing 3rd, got " + got.g.change);
  ok(near(got.h.change, capped(C.BONUS_PER_PLACE)), "seed 8 finishing 7th");
  eq([got.a.change, got.b.change], [0, 0]);
  ok(near(got.c.change, capped(-C.PENALTY_PER_PLACE)), "seed 3 finishing 4th, got " + got.c.change);
  ok(near(got.f.change, capped(-2 * C.PENALTY_PER_PLACE)), "seed 6 finishing 8th");
  for (const x of Object.values(got)) ok(Math.abs(x.change) <= C.MATCH_CAP + 1e-9, "over the match cap");
});

test("unrated players and no-shows are left out of seed and finish", () => {
  // x is unrated and finishes 1st; z is a no-show. Among the rated four, d (seed 4) finishes 1st.
  const got = by(B.fieldBonus_(fld(["x", null, 1], ["a", 3.0, 3], ["b", 2.8, 4], ["c", 2.6, 5], ["d", 2.4, 2], ["z", 2.9, "NS"])));
  eq([got.d.seed, got.d.finish], [4, 1]);
  ok(near(got.d.change, capped(3 * C.BONUS_PER_PLACE)), "seed 4 finishing 1st of the rated, got " + got.d.change);
  ok(!("x" in got) && !("z" in got));
});

test("equal ratings share the top seed, so finishing order among them is never a gain", () => {
  const got = B.fieldBonus_(fld(["a", 2.5, 2], ["b", 2.5, 1], ["c", 2.5, 3], ["d", 2.5, 4]));
  ok(got.every(x => x.seed === 1 && x.change <= 0));
});

test(`fewer than BONUS_MIN_FIELD rated players gives no bonus`, () => {
  eq(B.fieldBonus_(fld(["a", 3, 3], ["b", 2.5, 2], ["c", 2, 1], ["x", "", 4])), []);
});

suite("Public boards carry no phone numbers");

for (const file of ["leaderboard/ratings-api.gs", "leaderboard/supabase-sync.gs"]) {
  const { noPhones_ } = loadFns(file, ["noPhones_"]);
  test(`${file}: every phone field is dropped, at any depth; the rest is kept`, () => {
    const out = noPhones_({ breakPointOverall: [{ Name: "A", ID: "9810000001", "Contact Number": "+91 98100 00001", Rating: 3.1, Ranking: 1 }],
      breakPointAmericano: [{ "Player ID": "9810000001", "Player Name": "A", MP: 2 }], noida: [{ playerId: "9810000002", name: "B" }] });
    eq(out, { breakPointOverall: [{ Name: "A", Rating: 3.1, Ranking: 1 }], breakPointAmericano: [{ "Player Name": "A", MP: 2 }], noida: [{ name: "B" }] });
    ok(!/98100/.test(JSON.stringify(out)));
  });
}

suite("Ratings sheet · other-venue matches count at the home venue");

const X = loadFns("leaderboard/ratings-api.gs", ["crossVenueFormula_"]);
// Real formulas from the Rating&Ranking sheet (FS side).
const F = {
  amMP: '=IF($A2="","",COUNTIFS(FS_match!$E:$E,$A2,FS_match!$C:$C,"Americano")+N(SUMIFS(ADJUSTMENTS!$E:$E,ADJUSTMENTS!$A:$A,"FS",ADJUSTMENTS!$B:$B,$A2)))',
  amScore: '=IF($A2="","",SUMIFS(FS_match!$O:$O,FS_match!$E:$E,$A2,FS_match!$C:$C,"Americano")+N(SUMIFS(ADJUSTMENTS!$D:$D,ADJUSTMENTS!$A:$A,"FS",ADJUSTMENTS!$B:$B,$A2)))',
  tWon: '=IF($A7="","",COUNTIFS(FS_match!$E:$E,$A7,FS_match!$C:$C,"Tournament",FS_match!$N:$N,"W")+N(SUMIFS(ADJUSTMENTS!$H:$H,ADJUSTMENTS!$A:$A,"FS",ADJUSTMENTS!$B:$B,$A7)))',
  played: '=IF($A2="","",COUNTIFS(FS_match!$E:$E,$A2,FS_match!$C:$C,"Americano")+IFERROR(VLOOKUP($A2,FS_tournament!$A:$C,3,FALSE()),0))',
  avg: '=IF($A2="","",IFERROR(AVERAGEIFS(FS_match!$M:$M,FS_match!$E:$E,$A2,FS_match!$C:$C,"Americano"),0))',
};
const fs = f => X.crossVenueFormula_(f, "FS_match", "BP_match", "f");
const balanced = f => { let d = 0; for (const c of f) { d += c === "(" ? 1 : c === ")" ? -1 : 0; if (d < 0) return false; } return d === 0; };
const HOME = 'LOWER(LEFT(IFERROR(INDEX(Player_ID!$D:$D,MATCH($A2,Player_ID!$B:$B,0)),""),1))="f"';

test("every count and sum over FS_match also adds BP_match, only for First Serve players", () => {
  eq(fs(F.amMP), '=IF($A2="","",(COUNTIFS(FS_match!$E:$E,$A2,FS_match!$C:$C,"Americano")+IF(' + HOME + ',COUNTIFS(BP_match!$E:$E,$A2,BP_match!$C:$C,"Americano"),0))+N(SUMIFS(ADJUSTMENTS!$E:$E,ADJUSTMENTS!$A:$A,"FS",ADJUSTMENTS!$B:$B,$A2)))');
  for (const f of Object.values(F)) ok(balanced(fs(f)), "unbalanced: " + fs(f));
});
test("ADJUSTMENTS and the tab's own lookups are left alone", () => {
  ok(fs(F.amScore).includes('N(SUMIFS(ADJUSTMENTS!$D:$D,ADJUSTMENTS!$A:$A,"FS"'));
  ok(fs(F.played).includes("VLOOKUP($A2,FS_tournament!$A:$C,3,FALSE())"));
  ok(!/ADJUSTMENTS[^)]*BP_match/.test(fs(F.amScore)));
});
test("the row number follows the formula's own row", () => ok(fs(F.tWon).includes("MATCH($A7,Player_ID") && !fs(F.tWon).includes("$A2")));
test("average finish = all ranked finishes at both venues, no-shows (text) left out", () => {
  const f = fs(F.avg);
  ok(balanced(f));
  ok(f.includes('SUMIFS(BP_match!$M:$M,BP_match!$E:$E,$A2,BP_match!$C:$C,"Americano")'));
  ok(f.includes('COUNTIFS(BP_match!$E:$E,$A2,BP_match!$C:$C,"Americano",BP_match!$M:$M,">0")'));
  ok(!f.includes("AVERAGEIFS"));
});
test("running it again changes nothing", () => { for (const f of Object.values(F)) eq(fs(fs(f)), fs(f)); });
test("typed values and blanks are never rewritten", () => { eq(fs("3.16"), "3.16"); eq(fs(""), ""); eq(fs(0), 0); });
test("the Break Point side mirrors it", () => {
  const bp = X.crossVenueFormula_(F.amMP.split("FS_match").join("BP_match").split('"FS"').join('"BP"'), "BP_match", "FS_match", "b");
  ok(bp.includes('IF(LOWER(LEFT(IFERROR(INDEX(Player_ID!$D:$D,MATCH($A2,Player_ID!$B:$B,0)),""),1))="b",COUNTIFS(FS_match!'));
});
