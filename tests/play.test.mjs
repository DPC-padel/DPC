// Add your game (/play/): levels, score reading, who can delete / leave, and the page ↔ database contract.
import { readFileSync } from "node:fs";
import { ROOT, extractFns, extractConsts, suite, test, ok, eq } from "./lib/harness.mjs";

const PAGE = "play/index.html";
const html = readFileSync(ROOT + PAGE, "utf8");
const sql = readFileSync(ROOT + "supabase/player-games.sql", "utf8");
const P = new Function(
  extractConsts(PAGE, ["LEVELS", "lvlOf", "num", "PAIRS", "newRR", "waitingOnYou", "yesCount", "canDelete", "canLeave"]) +
  "let RR;\n" + extractFns(PAGE, ["levelText", "readRounds"]) +
  "\nreturn { LEVELS, lvlOf, levelText, PAIRS, newRR, readRounds, setRR: r => { RR = r; }, waitingOnYou, yesCount, canDelete, canLeave };")();

suite("Add your game · levels");

test("ratings map to DPC's bands at the edges", () => {
  eq([1.5, 2.29, 2.3, 2.99, 3.0, 3.5, 3.51, 5].map(P.lvlOf),
     ["Beginner", "Beginner", "Lower intermediate", "Lower intermediate", "Intermediate", "Intermediate", "Intermediate+", "Intermediate+"]);
});
test("each level chip reads back as its own name", () => {
  for (const [name, lo, hi] of P.LEVELS) eq(P.levelText(lo, hi)[0], name, name);
});
test("custom and open-ended ranges", () => {
  eq(P.levelText("3.0", "3.5"), ["Intermediate", "rating 3.0–3.5"]);
  eq(P.levelText("2.5", "3.2"), ["Lower intermediate to Intermediate", "rating 2.5–3.2"]);
  eq(P.levelText("3.6", ""), ["Intermediate+", "rating 3.6+"]);
  eq(P.levelText("", "2.0"), ["Beginner", "rating up to 2.0"]);
});
test("no range means Any level", () => { eq(P.levelText("", ""), null); eq(P.levelText(null, undefined), null); });

suite("Add your game · reading the score");

const rr = (patch) => { const r = P.newRR(); Object.assign(r, patch); P.setRR(r); };
const err = fn => { try { fn(); return null; } catch (e) { return e.message; } };
test("nothing entered asks for the score", () => { rr({}); eq(err(P.readRounds), "Add the score."); });
test("half a set is caught, naming the set", () => {
  rr({ sets: [["6", "4"], ["3", ""], ["", ""]] }); eq(err(P.readRounds), "Set 2: enter both numbers.");
});
test("letters are not a score", () => { rr({ sets: [["6", "x"], ["", ""], ["", ""]] }); eq(err(P.readRounds), "Set 1: enter both numbers."); });
test("two sets, set 3 left empty", () => {
  rr({ sets: [["6", "4"], ["4", "6"], ["", ""]] });
  eq(P.readRounds(), [{ a: [1, 2], b: [3, 4], sets: [[6, 4], [4, 6]] }]);
});
test("the partner choice sets the teams", () => {
  for (const [pair, a, b] of [[0, [1, 2], [3, 4]], [1, [1, 3], [2, 4]], [2, [1, 4], [2, 3]]]) {
    rr({ pair, sets: [["6", "3"], ["", ""], ["", ""]] }); const r = P.readRounds()[0];
    eq([r.a, r.b], [a, b], "pair " + pair);
  }
});
test("rotated partners: one round per game entered, empty ones skipped", () => {
  rr({ mode: "rotate", games: [{ p: 0, x: "6", y: "2" }, { p: 1, x: "", y: "" }, { p: 2, x: "3", y: "6" }] });
  eq(P.readRounds(), [{ a: [1, 2], b: [3, 4], sets: [[6, 2]] }, { a: [1, 4], b: [2, 3], sets: [[3, 6]] }]);
});
test("rotated partners with nothing entered", () => { rr({ mode: "rotate" }); eq(err(P.readRounds), "Add at least one game's score."); });
test("every team split uses all 4 players once", () => {
  for (const [a, b] of P.PAIRS) eq([...a, ...b].sort(), [1, 2, 3, 4]);
});

suite("Add your game · who can delete or leave");

const G = (you, status) => ({ you, status });
test("the player who made it can delete until it counts", () => {
  eq(["open", "pending", "disputed", "confirmed"].map(s => P.canDelete(G(1, s))), [true, true, true, false]);
});
test("joined players can't delete", () => { ok(!P.canDelete(G(2, "open"))); ok(!P.canDelete(G(null, "open"))); });
test("joined players can leave only while it's planned", () => {
  eq(["open", "pending", "confirmed"].map(s => P.canLeave(G(3, s))), [true, false, false]);
});
test("the maker and outsiders can't leave", () => { ok(!P.canLeave(G(1, "open"))); ok(!P.canLeave(G(null, "open"))); });
test("never both buttons at once", () => {
  for (const you of [null, 1, 2, 3, 4]) for (const s of ["open", "pending", "confirmed", "disputed"])
    ok(!(P.canDelete(G(you, s)) && P.canLeave(G(you, s))), `${you}/${s}`);
});

suite("Add your game · confirming");

const seats = [{ seat: 1, has_phone: true }, { seat: 2, has_phone: true, answer: "yes" }, { seat: 3, has_phone: true }, { seat: 4, has_phone: false }];
test("the scorer isn't asked to confirm their own score", () => ok(!P.waitingOnYou({ you: 1, scored_by_seat: 1, status: "pending", seats })));
test("someone who hasn't answered is asked", () => ok(P.waitingOnYou({ you: 3, scored_by_seat: 1, status: "pending", seats })));
test("someone who answered isn't asked again", () => ok(!P.waitingOnYou({ you: 2, scored_by_seat: 1, status: "pending", seats })));
test("planned games ask nobody", () => ok(!P.waitingOnYou({ you: 3, scored_by_seat: null, status: "open", seats })));
test("count leaves out the scorer and players with no number", () => eq(P.yesCount({ scored_by_seat: 1, seats }), "1 of 2 confirmed"));

suite("Add your game · page ↔ database");

const called = [...new Set([...html.matchAll(/"(pg_[a-z_]+)"/g)].map(m => m[1]))];
test("the page calls the functions it should", () => {
  for (const fn of ["pg_mine", "pg_view", "pg_create", "pg_join", "pg_score", "pg_answer", "pg_correct", "pg_search", "pg_delete", "pg_leave"])
    ok(called.includes(fn), fn + " not called");
});
test("every function the page calls exists and the public may run it", () => {
  const grants = [...sql.matchAll(/grant execute on function([\s\S]*?)to anon/g)].map(m => m[1]).join(" ");
  for (const fn of called) {
    ok(new RegExp(`create or replace function public\\.${fn}\\(`).test(sql), fn + " missing in the SQL");
    ok(grants.includes("public." + fn + "("), fn + " not granted to anon");
  }
});
test("planned games disappear after the night of the next day, in both the game page and Your games", () => {
  const rule = "status = 'open' and date < (now() at time zone 'Asia/Kolkata')::date - 1";
  const view = sql.slice(sql.indexOf("function public.pg_view("), sql.indexOf("function public.pg_mine("));
  const mine = sql.slice(sql.indexOf("function public.pg_mine("), sql.indexOf("function public.pg_join("));
  ok(view.includes(rule), "pg_view lacks the expiry rule");
  ok(mine.replace("g.status", "status").replace("g.date", "date").includes(rule), "pg_mine lacks the expiry rule");
});
test("only the maker deletes, never a counted game; the maker can't leave", () => {
  const del = sql.slice(sql.indexOf("function public.pg_delete("), sql.indexOf("function public.pg_leave("));
  ok(/is distinct from 1/.test(del) && /status = 'confirmed'/.test(del));
  const leave = sql.slice(sql.indexOf("function public.pg_leave("), sql.indexOf("revoke all on function public.pg_delete"));
  ok(/me = 1/.test(leave) && /status <> 'open'/.test(leave));
});

suite("Add your game · page details");

test("the invite card shows only while spots are open, or to ask for confirmations", () => {
  ok(html.includes(`const share = ((g.status === "open" && !full) || (g.status === "pending" && g.you))`));
});
test("both ways of adding a score show the 'Save this score?' check", () => {
  eq((html.match(/confirmBox\("Save this score\?"/g) || []).length, 2);
});
test("planning a game asks 'Create this game?' and needs time, place and level", () => {
  ok(html.includes(`confirmBox("Create this game?"`));
  for (const s of ["Add a time", "Add where you're playing", "if (!LVL)"]) ok(html.includes(s), s);
});
test("the //PadelCollective logo is the home page's", () => {
  const home = readFileSync(ROOT + "index.html", "utf8");
  const sym = s => (s.match(/<symbol id="dpc-logo"[\s\S]*?<\/symbol>/) || [""])[0];
  ok(sym(html).length > 50, "no logo symbol on /play/");
  eq(sym(html), sym(home), "logo differs from the home page");
  ok(html.includes(`<use href="#dpc-logo"/>`));
});
test("the Games page banner opens /play/", () => {
  const cal = readFileSync(ROOT + "calender/index.html", "utf8");
  ok(/class="addgame"[^>]*href="\/play\/"|href="\/play\/"[^>]*class="addgame"/.test(cal), "banner link missing");
});
