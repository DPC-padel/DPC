// ============================================================
//  Delhi//PadelCollective — Ratings API (Rating&Ranking sheet)
//
//  Bound to the "Rating&Ranking" spreadsheet. Replaces, in one script:
//    - the Break Point, First Serve and Net Positive leaderboard endpoints
//    - Master's getPlayer / getPlayerMatches / getAllMatches
//    - the Dashboard → Supabase sync (and Break Point / First Serve / Net Positive
//      in the leaderboard sync)
//
//  GET ?action=
//    breakPoint | firstServe | netPositive → same JSON the old leaderboard endpoints sent, minus phone numbers
//    getPlayer&phone=…&key=…          → { success, player }      (key: the one login hands out)
//    getPlayerMatches&phone=…&key=…   → { success, phone, total, matches }
//    getAllMatches                    → { success, total, matches } (no phones)
//    sync                             → rebuild leaderboard_cache + dashboard_cache now
//
//  Reads only the tabs the sheet calculates (BP_/FS_/NP_final, _Americano,
//  _tournament, FS_personal), the match tabs and Player_ID — by header name,
//  so moving columns doesn't break it.
//
//  Net Positive works like Break Point: tabs NP_match, NP_Americano, NP_tournament
//  and NP_final, made by DPC menu → Set up Net Positive tabs. Until those tabs
//  exist, the Net Positive board is simply empty.
//
//  Ranking: only players with MIN_MATCHES+ matches are ranked (by rating),
//  everyone else gets a blank Ranking — the sheet's own Ranking column is ignored.
//
//  Beat-the-field bonus: every sync rewrites the Competitive_bonus tab (BP/FS/NP bonus
//  per player) from Americano matches on/after BONUS_FROM.
//
//  SETUP: Extensions → Apps Script in the Rating&Ranking sheet, paste this,
//  put the service_role key on SB_SERVICE_KEY, set the DASH_SECRET Script Property
//  (Project Settings → Script Properties; same value as in the Players script), Deploy → New deployment → Web app
//  (Execute as: Me, Who has access: Anyone). Then run installTriggers() once.
// ============================================================

const SS = SpreadsheetApp.getActiveSpreadsheet();
const SB_URL         = 'https://zruqzybdpniofxbcwuat.supabase.co';
const SB_SERVICE_KEY = 'YOUR_LEGACY_SERVICE_ROLE_KEY_STARTS_WITH_eyJ'; // service_role — never commit the real one
const MIN_MATCHES = 2;
const VENUE = { BP: 'Breakpoint', FS: 'First Serve', NP: 'Net Positive' };
const VENUES = ['BP', 'FS', 'NP'];
// Beat-the-field adjustment (Americano only), against a player's seed (their rating's
// rank in that match): +BONUS_PER_PLACE per place above seed, -PENALTY_PER_PLACE per
// place below, kept within ±MATCH_CAP per match and ±BONUS_CAP in total per venue.
const BONUS_PER_PLACE = 0.005, PENALTY_PER_PLACE = 0.1, MATCH_CAP = 0.1, BONUS_CAP = 0.5, BONUS_MIN_FIELD = 4;
const BONUS_FROM = new Date(2026, 9, 5);   // 5 Oct 2026 (months are 0-based)


// ============================================================
//  HTTP
// ============================================================
function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    switch (p.action) {
      case 'breakPoint': return json_(noPhones_(build_().bp));
      case 'firstServe': return json_(noPhones_(build_().fs));
      case 'netPositive': return json_(noPhones_(build_().np));
      case 'getPlayer': {
        if (!keyOk_(p)) return json_({ success: false, message: 'Please log in again.' });
        const pl = build_().players.get(d10_(p.phone));
        return json_(pl ? { success: true, player: pl } : { success: false, message: 'Player not found' });
      }
      case 'getPlayerMatches': {
        if (!keyOk_(p)) return json_({ success: false, message: 'Please log in again.' });
        const ph = d10_(p.phone), m = build_().matches.get(ph) || [];
        return json_({ success: true, phone: ph, total: m.length, matches: m });
      }
      case 'getAllMatches': {
        const all = build_().allMatches;
        return json_({ success: true, ok: true, total: all.length, matches: all });
      }
      case 'sync':
      case 'syncDashboard': return json_(syncNow_());
      default: return json_({ success: false, message: 'Unknown action' });
    }
  } catch (err) {
    return json_({ success: false, message: String(err && err.message || err) });
  }
}
function doPost(e) {
  let body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) {}
  if (body.action === 'readBoard') {
    try { return json_(readBoard_(body)); }
    catch (err) { return json_({ success: false, message: String(err && err.message || err) }); }
  }
  return doGet(e);
}

// ============================================================
//  READ A SCORE BOARD PHOTO — founder page → Results → Upload photo
//  Claude reads names, round scores and totals; the founder page shows them
//  for checking before anything is saved. Needs the ANTHROPIC_KEY Script Property
//  (console.anthropic.com → API keys). Without it the photo button says so.
// ============================================================
const SB_PUBLISHABLE = 'sb_publishable_O5kl7By_s23gMXNULck-yw_cksU-9Oy';
function readBoard_(body) {
  const key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_KEY');
  if (!key) return { success: false, message: 'Photo reading is not switched on yet — use Upload sheet for now.' };
  // Same admin password as the founder page, checked by Supabase.
  const chk = UrlFetchApp.fetch(SB_URL + '/rest/v1/rpc/admin_next_match_id', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: SB_PUBLISHABLE, Authorization: 'Bearer ' + SB_PUBLISHABLE },
    payload: JSON.stringify({ pw: body.pw || '', v: 'BP', t: 'Americano' }),
  });
  if (chk.getResponseCode() >= 300) return { success: false, message: 'Please sign in again.' };
  if (!body.image) return { success: false, message: 'No photo received.' };

  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    payload: JSON.stringify({
      model: 'claude-opus-5-5', max_tokens: 16000, fallbacks: 'default',
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: body.image } },
        { type: 'text', text:
          'This is a padel Americano score board. Each row is one player: a name, then the points they won in each round, ' +
          'then usually a total after a vertical line. Ignore small numbers written above names (running subtotals) and ' +
          'circled numbers next to names (ranks). Read every player row, keeping round order. If a digit is unclear, give ' +
          'your best reading. Reply with JSON only, no other text: ' +
          '{"players":[{"name":"Saatvik","rounds":[15,16,13],"total":90}]} — use null for total if none is written.' },
      ] }],
    }),
  });
  const j = JSON.parse(res.getContentText());
  if (res.getResponseCode() >= 300) throw new Error('Claude: ' + ((j.error && j.error.message) || res.getResponseCode()));
  if (j.stop_reason === 'refusal') throw new Error('Claude could not read this photo.');
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('Could not read the board — try a straighter, closer photo.');
  const players = (JSON.parse(m[0]).players || []).filter(p => p && p.name && Array.isArray(p.rounds));
  return { success: true, players: players };
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// A player's dashboard key: HMAC of their 10-digit number. Login (Players script,
// same DASH_SECRET) hands it out; without it nobody can read someone's dashboard.
function dashKey_(phone) {
  const secret = PropertiesService.getScriptProperties().getProperty('DASH_SECRET');
  if (!secret) throw new Error('Set the DASH_SECRET Script Property');
  return Utilities.computeHmacSha256Signature(d10_(phone), secret)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
function keyOk_(p) { return !!(p.phone && p.key) && String(p.key) === dashKey_(p.phone); }

// Public copies of the boards: every phone-number field removed.
function noPhones_(o) {
  return JSON.parse(JSON.stringify(o, function (k, v) { return /^(id|player ?id|playerid|contact number|phone)$/i.test(k) ? undefined : v; }));
}


// ============================================================
//  READING THE SHEET
// ============================================================
// Last 10 digits: strips +91, spaces and dashes so every number compares the same.
function d10_(v) { const d = String(v == null ? '' : v).replace(/\D/g, ''); return d.length > 10 ? d.slice(-10) : d; }
function str_(v) { return String(v == null ? '' : v).trim(); }
function num_(v) { const n = Number(v); return isNaN(n) ? 0 : n; }
function round2_(v) { return Math.round(num_(v) * 100) / 100; }
function rank_(v) { const s = str_(v); return s === '' ? '' : (isNaN(Number(s)) ? s : Number(s)); }   // "NS" stays "NS"
function date_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, SS.getSpreadsheetTimeZone(), 'd MMM yyyy');
  return str_(v);
}
function venue_(v) {
  const k = str_(v).toLowerCase().replace(/\s+/g, '');
  return k === 'breakpoint' ? VENUE.BP : k === 'firstserve' ? VENUE.FS : k === 'netpositive' ? VENUE.NP : '';
}
// Venue name → its key ('BP' / 'FS' / 'NP'), or ''.
function venueKey_(name) { return VENUES.filter(function (k) { return VENUE[k] === name; })[0] || ''; }
function hasTab_(name) { return !!SS.getSheetByName(name); }

// { head, rows, col(label) } — col() finds the first header that starts with label.
function tab_(name) {
  const sh = SS.getSheetByName(name);
  if (!sh) throw new Error('Tab "' + name + '" not found');
  const v = sh.getDataRange().getValues();
  const head = v[0].map(str_);
  return {
    head: head,
    rows: v.slice(1),
    col: function (label) { const l = label.toLowerCase(); return head.findIndex(function (h) { return h.toLowerCase().indexOf(l) === 0; }); }
  };
}

// Overall board (BP_final / FS_final / NP_final): every column as-is, plus ID (phone),
// Girls, a 2-decimal Rating and our Ranking. Returns every row (opponent ratings
// need them all) but ranks only the ones keep(ID) lets on this board.
function finalRows_(ev, girls, keep) {
  if (!hasTab_(ev + '_final')) return [];
  const t = tab_(ev + '_final');
  const iName = t.col('Name'), iPhone = t.col('Contact Number'), iMP = t.col('Matches played');
  const rows = t.rows.filter(function (r) { return str_(r[iName]); }).map(function (r) {
    const o = {};
    t.head.forEach(function (h, i) { if (h) o[h] = r[i]; });
    o.ID = d10_(r[iPhone]);
    o.Name = str_(r[iName]);
    o.Rating = round2_(o.Rating);
    o['Matches played'] = num_(r[iMP]);
    o.Girls = girls(o.ID, o.Name);
    o.Ranking = '';
    return o;
  });
  const ranked = rows.filter(function (o) { return keep(o.ID) && o['Matches played'] >= MIN_MATCHES; })
    .sort(function (a, b) { return (b.Rating - a.Rating) || (num_(b.Score) - num_(a.Score)) || a.Name.localeCompare(b.Name); });
  ranked.forEach(function (o, i) {
    const prev = ranked[i - 1];
    o.Ranking = (prev && prev.Rating === o.Rating && num_(prev.Score) === num_(o.Score)) ? prev.Ranking : i + 1;
  });
  return rows;
}

// Americano / tournament / personal boards in the old endpoints' shape.
// Players who haven't played that format are left out, as before.
function subRows_(name, keep) {
  if (!hasTab_(name)) return [];
  const t = tab_(name);
  const iN = t.col('Name'), iP = t.col('Contact Number'), iMP = t.col('MP'), iS = t.col('Score'),
        iW = t.col('Won'), iL = t.col('Loss'), iF = t.col('F Pts'), iA = t.col('A Pts');
  return t.rows.filter(function (r) { return str_(r[iN]) && num_(r[iMP]) > 0 && keep(d10_(r[iP])); }).map(function (r) {
    const o = { MP: num_(r[iMP]), Score: num_(r[iS]), 'Player ID': d10_(r[iP]), 'Player Name': str_(r[iN]) };
    if (iW >= 0) { o.won = num_(r[iW]); o.Loss = num_(r[iL]); o['F Pts'] = num_(r[iF]); o['A pts'] = num_(r[iA]); }
    return o;
  });
}

// Everything the endpoints and the syncs need, from one read of the sheet.
function build_() {
  // Player_ID first: it holds the Girls column (optional) the boards need.
  const pid = tab_('Player_ID');
  const P = { phone: pid.col('Contact Number'), name: pid.col('Name'), venue: pid.col('Venue'), self: pid.col('Self Rating'),
              rkH: pid.col('Ranking History'), rtH: pid.col('Rating History'), girl: pid.col('Girls') };
  const girlPhones = {}, girlNames = {};
  if (P.girl >= 0) pid.rows.forEach(function (r) {
    if (!/^(true|yes|y|1)$/i.test(str_(r[P.girl]))) return;
    if (d10_(r[P.phone])) girlPhones[d10_(r[P.phone])] = true;
    girlNames[str_(r[P.name]).toLowerCase()] = true;
  });
  const girls = function (phone, name) { return !!(phone && girlPhones[phone]) || !!girlNames[String(name).toLowerCase()]; };

  // A player whose Player_ID Venue is set only shows on that venue's boards; blank shows on all.
  const home = {};
  pid.rows.forEach(function (r) { const ph = d10_(r[P.phone]), v = venue_(r[P.venue]); if (ph && v) home[ph] = v; });
  const keep = {}, boards = {}, onBoard = {};
  VENUES.forEach(function (k) {
    keep[k] = function (ph) { return !home[ph] || home[ph] === VENUE[k]; };
    boards[k] = finalRows_(k, girls, keep[k]);
    onBoard[k] = {};
    boards[k].forEach(function (o) { if (o.ID) onBoard[k][o.ID] = o; });
  });

  const bp = {
    breakPointOverall:    boards.BP.filter(function (o) { return keep.BP(o.ID); }),
    breakPointAmericano:  subRows_('BP_Americano', keep.BP),
    breakPointTournament: subRows_('BP_tournament', keep.BP),
  };
  const fs = {
    rankings:         boards.FS.filter(function (o) { return keep.FS(o.ID); }),
    firstServe:       subRows_('FS_Americano', keep.FS),
    pmMatchScores:    subRows_('FS_personal', keep.FS),
    tournamentScores: subRows_('FS_tournament', keep.FS),
  };
  const np = {
    netPositiveOverall:    boards.NP.filter(function (o) { return keep.NP(o.ID); }),
    netPositiveAmericano:  subRows_('NP_Americano', keep.NP),
    netPositiveTournament: subRows_('NP_tournament', keep.NP),
  };

  // Matches, in the shape Master's getPlayerMatches sent.
  const matches = new Map(), allMatches = [], played = { BP: {}, FS: {}, NP: {} }, events = [];
  VENUES.forEach(function (k) {
    const t = matchTab_(k);
    if (!t) return;
    const I = { id: t.col('Match ID'), date: t.col('Date'), type: t.col('Type'), stage: t.col('Stage'), name: t.col('Player Name'), phone: t.col('Contact Number'),
                partner: t.col('Partner'), o1: t.col('Opp 1'), o2: t.col('Opp 2'), scores: t.col('Scores'),
                pf: t.col('Points For'), pa: t.col('Points Against'), rank: t.col('Rank'), result: t.col('Result') };
    const rows = t.rows.filter(function (r) { return str_(r[I.id]) && str_(r[I.id]) !== 'ARCHIVE' && str_(r[I.name]); });
    const byEvent = {};
    rows.forEach(function (r) { const id = str_(r[I.id]); (byEvent[id] = byEvent[id] || []).push(r); });

    // Americanos for the ledger; updateLedger_ scores each one once.
    Object.keys(byEvent).forEach(function (id) {
      const ev = byEvent[id];
      if (!/americano/i.test(str_(ev[0][I.type]))) return;
      const when = ev[0][I.date] instanceof Date ? ev[0][I.date] : new Date(str_(ev[0][I.date]));
      events.push({ k: k, id: id, when: when, field: ev.map(function (r) {
        const ph = d10_(r[I.phone]), b = onBoard[k][ph];
        return { phone: ph, name: str_(r[I.name]), rating: b ? b.Rating : null, rank: rank_(r[I.rank]) };
      }) });
    });

    rows.forEach(function (r) {
      const id = str_(r[I.id]), type = str_(r[I.type]), ph = d10_(r[I.phone]), date = date_(r[I.date]);
      allMatches.push({ matchId: id, date: date, name: str_(r[I.name]), venue: VENUE[k], type: type });
      if (!ph) return;
      played[k][ph] = (played[k][ph] || 0) + 1;
      const m = { matchId: id, matchType: type, venue: VENUE[k], date: date, playerName: str_(r[I.name]), phone: Number(ph) };
      if (/americano/i.test(type)) {
        m.rank = rank_(r[I.rank]);
        m.total = num_(r[I.pf]);
        m.roundScores = str_(r[I.scores]);
        m.opponents = byEvent[id].filter(function (o) { return o !== r; }).map(function (o) {
          const oph = d10_(o[I.phone]), b = onBoard[k][oph];
          return { playerName: str_(o[I.name]), rank: rank_(o[I.rank]),
                   total: num_(o[I.pf]), rating: b ? b.Rating : '', roundScores: str_(o[I.scores]) };
        });
      } else {
        m.partner = str_(r[I.partner]); m.opp1 = str_(r[I.o1]); m.opp2 = str_(r[I.o2]);
        m.score = num_(r[I.pf]) + '-' + num_(r[I.pa]);
        m.result = str_(r[I.result]);
        m.stage = str_(r[I.stage]);   // tournaments: Group / Semi / Final
      }
      if (!matches.has(ph)) matches.set(ph, []);
      matches.get(ph).push(m);
    });
  });

  // Players, in the shape Master's getPlayer sent. Venue: Player_ID's, else
  // the venue they've played most at (ties: Break Point, First Serve, Net Positive).
  // Rating/ranking come from that board.
  const players = new Map();
  pid.rows.forEach(function (r) {
    const ph = d10_(r[P.phone]), name = str_(r[P.name]);
    if (!ph || !name || players.has(ph)) return;
    let most = '';
    VENUES.forEach(function (k) { if ((played[k][ph] || 0) > (most ? played[most][ph] || 0 : 0)) most = k; });
    const venue = venue_(r[P.venue]) || (most ? VENUE[most] : '');
    const vk = venueKey_(venue), b = vk ? onBoard[vk][ph] : null;
    const self = str_(r[P.self]) === '' ? null : num_(r[P.self]);
    players.set(ph, {
      name: name, phone: ph, venue: venue,
      rating: b ? b.Rating : self,
      ranking: b && b.Ranking !== '' ? b.Ranking : null,
      selfRating: self,
      ratingHistory: P.rtH >= 0 ? str_(r[P.rtH]) : '',
      rankingHistory: P.rkH >= 0 ? str_(r[P.rkH]) : '',
    });
  });

  return { bp: bp, fs: fs, np: np, players: players, matches: matches, allMatches: allMatches, events: events, home: home, played: played };
}


// ============================================================
//  BEAT-THE-FIELD — Competitive_ledger (each match once) → Competitive_bonus (totals)
// ============================================================
// One Americano: [{ phone, name, rating, rank }] → [{ phone, name, seed, finish, change }].
// Only rated players with a numeric finish count; seed and finish are ranked within that group.
function fieldBonus_(field) {
  const f = field.filter(function (p) { return p.phone && p.rating != null && p.rating !== '' && typeof p.rank === 'number'; });
  if (f.length < BONUS_MIN_FIELD) return [];
  return f.map(function (p) {
    const seed = 1 + f.filter(function (o) { return o.rating > p.rating; }).length;
    const finish = 1 + f.filter(function (o) { return o.rank < p.rank; }).length;
    const raw = seed > finish ? BONUS_PER_PLACE * (seed - finish)
              : seed < finish ? -PENALTY_PER_PLACE * (finish - seed) : 0;
    const change = Math.round(Math.max(-MATCH_CAP, Math.min(MATCH_CAP, raw)) * 1000) / 1000;
    return { phone: p.phone, name: p.name, seed: seed, finish: finish, change: change };
  });
}

// Scores every Americano not yet in Competitive_ledger (once, frozen), then returns
// each player's total per venue: { BP: { phone: total }, FS: { … }, NP: { … } }.
// To re-score a match (e.g. a result was corrected), delete its rows from the ledger.
function updateLedger_(d) {
  const lock = LockService.getDocumentLock();
  lock.waitLock(30000);
  try {
    const sh = SS.getSheetByName('Competitive_ledger') || SS.insertSheet('Competitive_ledger');
    if (sh.getLastRow() === 0) {
      sh.appendRow(['Recorded', 'Tab', 'Match ID', 'Match date', 'Name', 'Contact Number', 'Seed', 'Finish', 'Change', 'Counts at']);
      sh.setFrozenRows(1);
    }
    const old = sh.getDataRange().getValues().slice(1);
    const done = {};
    old.forEach(function (r) { done[r[1] + '|' + r[2]] = true; });
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const now = new Date(), add = [];
    d.events.forEach(function (e) {
      if (done[e.k + '|' + e.id] || !(e.when >= BONUS_FROM) || !(e.when < today)) return;
      const res = fieldBonus_(e.field);
      if (!res.length) { add.push([now, e.k, e.id, e.when, '(not scored: fewer than ' + BONUS_MIN_FIELD + ' rated players)', '', '', '', 0, '']); return; }
      res.forEach(function (p) {
        const to = venueKey_(d.home[p.phone]) || e.k;   // counts at home venue
        add.push([now, e.k, e.id, e.when, p.name, Number(p.phone), p.seed, p.finish, p.change, to]);
      });
    });
    if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, add[0].length).setValues(add);
    const bonus = { BP: {}, FS: {}, NP: {} };
    old.concat(add).forEach(function (r) {
      const to = str_(r[9]), ph = d10_(r[5]);
      if (bonus[to] && ph) bonus[to][ph] = (bonus[to][ph] || 0) + num_(r[8]);
    });
    return bonus;
  } finally { lock.releaseLock(); }
}

// Competitive_bonus tab: one row per Player_ID player, for the Rating formula to look up.
// NP Bonus is a new last column, so the BP / FS lookups (columns C and D) don't move.
function writeBonusTab_(d, bonus) {
  const sh = SS.getSheetByName('Competitive_bonus') || SS.insertSheet('Competitive_bonus');
  const cap = function (v) { return Math.round(Math.max(-BONUS_CAP, Math.min(BONUS_CAP, v || 0)) * 1000) / 1000; };
  const rows = [['Name', 'Contact Number', 'BP Bonus', 'FS Bonus', 'NP Bonus']];
  d.players.forEach(function (p, ph) { rows.push([p.name, Number(ph), cap(bonus.BP[ph]), cap(bonus.FS[ph]), cap(bonus.NP[ph])]); });
  sh.clearContents();
  sh.getRange(1, 1, rows.length, 5).setValues(rows);
}


// ============================================================
//  SUPABASE SYNC — leaderboard_cache (breakPoint, firstServe, netPositive) + dashboard_cache
// ============================================================
function sb_(method, path, payload) {
  const opts = {
    method: method, contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: SB_SERVICE_KEY, Authorization: 'Bearer ' + SB_SERVICE_KEY, Prefer: 'resolution=merge-duplicates,return=minimal' },
  };
  if (payload) opts.payload = JSON.stringify(payload);
  const res = UrlFetchApp.fetch(SB_URL + '/rest/v1/' + path, opts);
  if (res.getResponseCode() >= 300) throw new Error(method + ' ' + path.split('?')[0] + ' failed: HTTP ' + res.getResponseCode() + ' — ' + res.getContentText());
}

function syncAll() {
  syncMatchTabs_();
  const d = build_(), now = new Date().toISOString();
  listAtHomeVenue_();
  writeBonusTab_(d, updateLedger_(d));
  sb_('post', 'leaderboard_cache', [
    { source: 'breakPoint',  payload: noPhones_(d.bp), updated_at: now },
    { source: 'firstServe',  payload: noPhones_(d.fs), updated_at: now },
    { source: 'netPositive', payload: noPhones_(d.np), updated_at: now },
  ]);
  const rows = [];
  d.players.forEach(function (p, ph) { rows.push({ phone: ph, key: dashKey_(ph), player: p, matches: d.matches.get(ph) || [], updated_at: now }); });
  if (rows.length < 50) throw new Error('Only ' + rows.length + ' players in Player_ID — not syncing, so the dashboards are not wiped');
  sb_('post', 'dashboard_cache', rows);
  sb_('delete', 'dashboard_cache?updated_at=lt.' + encodeURIComponent(now));   // players no longer in Player_ID
  Logger.log('Synced ' + rows.length + ' players and all three boards.');
}

// Locked + debounced: overlapping pings can't stack; a burst collapses into one sync.
function syncNow_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return { ok: true, skipped: 'a sync is already running' };
  try {
    const props = PropertiesService.getScriptProperties();
    if (Date.now() - Number(props.getProperty('lastSyncAt') || 0) < 15000) return { ok: true, skipped: 'synced <15s ago' };
    syncAll();
    props.setProperty('lastSyncAt', String(Date.now()));
    return { ok: true, synced: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally {
    lock.releaseLock();
  }
}


// ============================================================
//  TRIGGERS — run installTriggers() once from the editor
// ============================================================
// An edit fires onChange many times; (re)schedule one sync a minute out instead.
function onSheetChange() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'runSyncNow') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('runSyncNow').timeBased().after(60 * 1000).create();
}
function runSyncNow() { syncNow_(); }

function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['onSheetChange', 'runSyncNow', 'syncAll'].indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('onSheetChange').forSpreadsheet(SS).onChange().create();
  ScriptApp.newTrigger('runSyncNow').timeBased().everyHours(1).create();   // safety net
}


// ============================================================
//  HISTORY SNAPSHOT — DPC menu → Record ranking & rating snapshot
// ============================================================
function onOpen() {
  SpreadsheetApp.getUi().createMenu('DPC')
    .addItem('Record ranking & rating snapshot', 'recordSnapshot')
    .addItem('Sync website now', 'syncAll')
    .addItem('Fill blank venues', 'fillVenues')
    .addItem('Set up Net Positive tabs', 'setupNetPositiveTabs')
    .addItem('Copy all matches to Supabase', 'importMatchesToSupabase')
    .addSeparator()
    .addItem('Archive: test on a copy', 'archiveTest')
    .addItem('Archive: switch for real', 'archiveSwitch')
    .addToUi();
}


// ============================================================
//  NET POSITIVE — DPC menu → Set up Net Positive tabs (run once)
// ============================================================
// Copies BP_match / BP_Americano / BP_tournament / BP_final to NP_ tabs. NP_match
// keeps its headers, dropdowns and formula columns but no games. The other three
// get their formulas pointed at Net Positive: NP_ tabs instead of BP_, no First
// Serve matches, "NP" rows in ADJUSTMENTS (listed in a new column S), and the
// NP Bonus column of Competitive_bonus. The Break Point tabs are not touched.
function setupNetPositiveTabs() {
  const ui = SpreadsheetApp.getUi();
  const tabs = ['match', 'Americano', 'tournament', 'final'];
  const there = tabs.filter(function (t) { return hasTab_('NP_' + t); });
  if (there.length) { ui.alert('Already set up: ' + there.map(function (t) { return 'NP_' + t; }).join(', ') + '.\nDelete those tabs first to make them again.'); return; }

  tabs.forEach(function (t) {
    const sh = SS.getSheetByName('BP_' + t).copyTo(SS).setName('NP_' + t);
    const last = sh.getLastRow(), cols = sh.getLastColumn();
    if (last < 2) return;
    const range = sh.getRange(2, 1, last - 1, cols), fs = range.getFormulas();
    if (t === 'match') {   // no games: keep only the formula cells
      range.clearContent();
      range.setFormulas(fs);
      return;
    }
    // Rewrite formula cells column by column, leaving typed values (e.g. Initial R) as they are.
    for (let c = 0; c < cols; c++) {
      let start = -1, run = [];
      const flush = function () { if (run.length) sh.getRange(start + 2, c + 1, run.length, 1).setFormulas(run); start = -1; run = []; };
      fs.forEach(function (row, i) {
        if (!row[c]) { flush(); return; }
        if (start < 0) start = i;
        run.push([npFormula_(row[c])]);
      });
      flush();
    }
  });

  // ADJUSTMENTS: an "NP list #" column, like "BP list #", so NP adjustment rows list players.
  const adj = SS.getSheetByName('ADJUSTMENTS');
  if (adj && adj.getLastRow() > 1) {
    adj.getRange(1, 19).setValue('NP list # (auto)');
    const q = adj.getRange(2, 17, adj.getLastRow() - 1, 1).getFormulas();
    adj.getRange(2, 19, q.length, 1).setFormulas(q.map(function (r) {
      return [r[0].split('$Q').join('$S').split('"BP"').join('"NP"').split('BP_match!').join('NP_match!')];
    }));
  }
  ui.alert('Net Positive tabs are ready: NP_match, NP_Americano, NP_tournament, NP_final.\nEnter Net Positive games in NP_match, then DPC → Sync website now.');
}

// One Break Point formula → the same formula for Net Positive.
function npFormula_(f) {
  f = f.replace(/\+(COUNTIFS|SUMIFS)\(FS_match![^()]*\)/g, '');                 // count Net Positive's own matches only
  f = f.split('BP_match!').join('NP_match!').split('BP_Americano!').join('NP_Americano!').split('BP_tournament!').join('NP_tournament!');
  f = f.replace(/ADJUSTMENTS!\$A:\$A,"BP"/g, 'ADJUSTMENTS!$A:$A,"NP"').split('ADJUSTMENTS!$Q:$Q').join('ADJUSTMENTS!$S:$S');
  f = f.replace(/\+SUMIF\(Competitive_bonus!\$A:\$A,\$A\d+,Competitive_bonus!\$D:\$D\)/g, '')
       .split('Competitive_bonus!$C:$C').join('Competitive_bonus!$E:$E');   // NP Bonus
  return f;
}

// Appends "dd.mm.yyyy, value" to each ranked/rated player's history in Player_ID.
function recordSnapshot() {
  const d = build_(), sh = SS.getSheetByName('Player_ID'), t = tab_('Player_ID');
  const iPh = t.col('Contact Number'), iRk = t.col('Ranking History'), iRt = t.col('Rating History');
  const today = Utilities.formatDate(new Date(), SS.getSpreadsheetTimeZone(), 'dd.MM.yyyy');
  const add = function (hist, v) { return (str_(hist) ? str_(hist) + '; ' : '') + today + ', ' + v; };
  const rk = [], rt = [];
  t.rows.forEach(function (r) {
    const p = d.players.get(d10_(r[iPh])), onBoard = p && p.ranking != null;
    rk.push([onBoard ? add(r[iRk], p.ranking) : r[iRk]]);
    rt.push([onBoard ? add(r[iRt], p.rating) : r[iRt]]);
  });
  if (!t.rows.length) return;
  sh.getRange(2, iRk + 1, rk.length, 1).setValues(rk);
  sh.getRange(2, iRt + 1, rt.length, 1).setValues(rt);
  syncAll();
}


// ============================================================
//  VENUES — DPC menu → Fill blank venues
// ============================================================
// Blank Player_ID Venue → the only venue they've played at. Players who've played
// at more than one are left blank and listed, for a person to decide.
function fillVenues() {
  const d = build_(), sh = SS.getSheetByName('Player_ID'), t = tab_('Player_ID');
  const iPh = t.col('Contact Number'), iN = t.col('Name'), iV = t.col('Venue'), several = [];
  if (iV < 0 || iPh < 0) throw new Error('Player_ID needs "Venue" and "Contact Number" columns');
  const out = t.rows.map(function (r) {
    const ph = d10_(r[iPh]);
    const at = VENUES.filter(function (k) { return d.played[k][ph]; });
    if (venue_(r[iV]) || !ph || !at.length) return [r[iV]];
    if (at.length > 1) { several.push(str_(r[iN]) + ' (' + ph + '): ' + at.map(function (k) { return k + ' ' + d.played[k][ph]; }).join(', ')); return [r[iV]]; }
    return [VENUE[at[0]]];
  });
  if (out.length) sh.getRange(2, iV + 1, out.length, 1).setValues(out);
  SpreadsheetApp.getUi().alert(several.length ? 'Played at more than one venue, fill these yourself:\n' + several.join('\n') : 'All venues filled.');
}


// ============================================================
//  HOME VENUE — DPC menu → Include other-venue matches
// ============================================================
// A player whose Player_ID Venue is set gets ALL their matches counted at that
// venue: their matches in the other venue's tab are added to their home
// Americano / tournament / final numbers. Players with a blank Venue are
// unchanged (each venue counts only its own tab). Safe to run again.
// Break Point and First Serve only; Net Positive counts its own tab.
const VENUE_TABS = {
  BP: { match: 'BP_match', other: 'FS_match', letter: 'b', cols: { BP_Americano: ['C', 'D'], BP_tournament: ['C', 'D', 'E', 'F', 'G', 'H'], BP_final: ['I', 'J'] } },
  FS: { match: 'FS_match', other: 'BP_match', letter: 'f', cols: { FS_Americano: ['C', 'D'], FS_tournament: ['C', 'D', 'E', 'F', 'G', 'H'], FS_final: ['I', 'J'] } },
};

// One formula → the same formula that also counts the other venue's matches
// for players whose home is this venue. Returns it unchanged if already done.
function crossVenueFormula_(f, own, other, letter) {
  if (!f || f.charAt(0) !== '=' || f.indexOf(other + '!') !== -1) return f;
  const a = (f.match(/\$A(\d+)/) || [])[0];
  if (!a) return f;
  const home = 'LOWER(LEFT(IFERROR(INDEX(Player_ID!$D:$D,MATCH(' + a + ',Player_ID!$B:$B,0)),""),1))="' + letter + '"';
  const swap = function (t) { return t.split(own + '!').join(other + '!'); };
  // Every count / sum over this venue's match tab also adds the other tab's, for home players.
  f = f.replace(new RegExp('\\b(COUNTIFS|SUMIFS)\\(' + own + '!([^()]*)\\)', 'g'), function (m) {
    return '(' + m + '+IF(' + home + ',' + swap(m) + ',0))';
  });
  // Average Americano finish: AVERAGEIFS over two tabs = (sum of ranks) / (number of ranked finishes)
  f = f.replace(new RegExp('AVERAGEIFS\\(' + own + '!(\\$[A-Z]+:\\$[A-Z]+),([^()]*)\\)', 'g'), function (m, rankCol, rest) {
    const sum = 'SUMIFS(' + own + '!' + rankCol + ',' + rest + ')', cnt = 'COUNTIFS(' + rest + ',' + own + '!' + rankCol + ',">0")';
    return '((' + sum + '+IF(' + home + ',' + swap(sum) + ',0))/(' + cnt + '+IF(' + home + ',' + swap(cnt) + ',0)))';
  });
  return f;
}

function includeOtherVenueMatches() {
  let changed = 0;
  Object.keys(VENUE_TABS).forEach(function (k) {
    const v = VENUE_TABS[k];
    Object.keys(v.cols).forEach(function (tab) {
      const sh = SS.getSheetByName(tab);
      if (!sh) throw new Error('Tab "' + tab + '" not found');
      const last = sh.getLastRow();
      if (last < 2) return;
      v.cols[tab].forEach(function (col) {
        const range = sh.getRange(col + '2:' + col + last), fs = range.getFormulas();
        // Write back runs of formula cells only, so typed values are never cleared.
        let start = -1, run = [];
        const flush = function () { if (run.length) { sh.getRange(col + (start + 2) + ':' + col + (start + 1 + run.length)).setFormulas(run); } run = []; start = -1; };
        fs.forEach(function (row, i) {
          if (!row[0]) { flush(); return; }
          const nf = crossVenueFormula_(row[0], v.match, v.other, v.letter);
          if (nf !== row[0]) changed++;
          if (start < 0) start = i;
          run.push([nf]);
        });
        flush();
      });
    });
  });
  const listed = listAtHomeVenue_();
  SpreadsheetApp.getUi().alert('Other-venue matches now count at each player\'s home venue.\n' + changed + ' formulas updated, ' + listed + ' players added to their home board.');
}

// A home-venue player with no matches at home (only at the other venue) isn't
// listed on the home tabs. An ADJUSTMENTS row for that venue lists them — the
// sheet's own mechanism. Returns how many rows it added. (Break Point / First Serve only.)
function listAtHomeVenue_() {
  const adj = SS.getSheetByName('ADJUSTMENTS'), pid = tab_('Player_ID');
  if (!adj) return 0;
  const iN = pid.col('Name'), iV = pid.col('Venue');
  const played = { BP: {}, FS: {} };
  ['BP', 'FS'].forEach(function (k) { tab_(k + '_match').rows.forEach(function (r) { const n = str_(r[4]); if (n) played[k][n] = true; }); });
  const a = adj.getRange(2, 1, Math.max(adj.getLastRow() - 1, 1), 2).getValues();
  const has = {};
  a.forEach(function (r) { if (str_(r[0]) && str_(r[1])) has[str_(r[0]) + '|' + str_(r[1])] = true; });
  const add = [];
  pid.rows.forEach(function (r) {
    const n = str_(r[iN]), v = venue_(r[iV]), k = v === VENUE.BP ? 'BP' : v === VENUE.FS ? 'FS' : '';
    const o = k === 'BP' ? 'FS' : 'BP';
    if (k && n && !played[k][n] && played[o][n] && !has[k + '|' + n]) { add.push([k, n]); has[k + '|' + n] = true; }
  });
  if (!add.length) return 0;
  let row = a.findIndex(function (r) { return !str_(r[0]) && !str_(r[1]); });
  row = row < 0 ? adj.getLastRow() + 1 : row + 2;
  add.forEach(function (x, i) {
    adj.getRange(row + i, 1, 1, 2).setValues([x]);
    adj.getRange(row + i, 16).setValue('Listed at home venue (plays only at the other venue)');
  });
  return add.length;
}


// ============================================================
//  MATCHES → SUPABASE — DPC menu → Copy all matches to Supabase
//  Copies every row of BP_match / FS_match / NP_match into the Supabase `matches`
//  table (supabase/matches.sql). Safe to run again: each row is keyed by
//  "TAB!row", so a re-run updates instead of duplicating. Changes nothing in the sheet.
//  Only before the switch below — afterwards Supabase is the master copy.
// ============================================================
function importMatchesToSupabase() {
  if (matchesInSupabase_()) { SpreadsheetApp.getUi().alert('Matches already live in Supabase — nothing to copy.'); return; }
  const report = [];
  VENUES.forEach(function (v) {
    const out = sheetMatchRows_(SS, v);
    if (!out) return;
    for (let k = 0; k < out.length; k += 500) sb_('post', 'matches?on_conflict=import_key', out.slice(k, k + 500));
    const inSb = sbCount_('matches?select=id&limit=1&source=eq.sheet-import&venue=eq.' + v);
    report.push(v + '_match: ' + out.length + ' rows in sheet, ' + inSb + ' in Supabase' + (String(out.length) === inSb ? '  ✓' : '  ✗ MISMATCH'));
  });
  SpreadsheetApp.getUi().alert('Matches copied to Supabase\n\n' + report.join('\n'));
}

// One tab's filled rows in the Supabase `matches` shape (null if the tab doesn't exist).
function sheetMatchRows_(ss, v) {
  const tab = v + '_match', sh = ss.getSheetByName(tab), tz = ss.getSpreadsheetTimeZone();
  if (!sh) return null;
  const num = function (x) { return (x === '' || x === null || isNaN(Number(x))) ? null : Number(x); };
  const txt = function (x) { return (x === '' || x === null) ? null : String(x).trim(); };
  const rows = sh.getDataRange().getValues(), out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!txt(r[0]) || !txt(r[4])) continue;              // blank or half-filled row
    const t = String(r[2]).trim().toUpperCase();
    out.push({
      import_key: tab + '!' + (i + 1), source: 'sheet-import', venue: v,
      match_id: txt(r[0]),
      date: r[1] instanceof Date ? Utilities.formatDate(r[1], tz, 'yyyy-MM-dd') : null,
      type: t[0] === 'A' ? 'Americano' : t[0] === 'T' ? 'Tournament' : 'Personal',
      stage: txt(r[3]), player_name: txt(r[4]),
      phone: txt(r[5]) ? String(r[5]).replace(/\D/g, '').slice(-10) : null,
      partner: txt(r[6]), opp1: txt(r[7]), opp2: txt(r[8]), scores: txt(r[9]),
      points_for: num(r[10]), points_against: num(r[11]), rank: txt(r[12]),
      result: txt(r[13]), score: num(r[14]), notes: txt(r[15]),
    });
  }
  return out;
}

function sbHeaders_(extra) {
  const h = { apikey: SB_SERVICE_KEY, Authorization: 'Bearer ' + SB_SERVICE_KEY };
  Object.keys(extra || {}).forEach(function (k) { h[k] = extra[k]; });
  return h;
}
function sbCount_(path) {
  const res = UrlFetchApp.fetch(SB_URL + '/rest/v1/' + path, { method: 'get', muteHttpExceptions: true, headers: sbHeaders_({ Prefer: 'count=exact' }) });
  return (res.getHeaders()['Content-Range'] || res.getHeaders()['content-range'] || '').split('/')[1];
}


// ============================================================
//  30 DAYS IN THE SHEET, THE REST IN SUPABASE
//
//  Supabase `matches` holds every match. Each *_match tab holds:
//    1. one row per player who ever played there, in today's order — that order
//       decides the row order of every rating tab, where Initial R and Manual bonus
//       are typed per row, so it must never change;
//    2. ARCHIVE rows: older games summed per player / type / result, with the game
//       count in column S (Games);
//    3. every game of the last 30 days, one row each (Games = 1).
//  The rating tabs count games with SUMIFS(…Games…) instead of COUNTIFS(…), so the
//  totals — and every rating and rank — come out exactly as before.
//
//  DPC menu → Archive: test on a copy   makes a copy of this sheet, switches the copy,
//                                       and lists any player whose numbers changed.
//  DPC menu → Archive: switch for real  only after a clean test; keeps a backup copy.
//  After the switch every sync refreshes the match tabs from Supabase, and the
//  dashboards' match history comes from Supabase. Add results on the founder page.
// ============================================================
const KEEP_DAYS = 30;
const RATING_TABS = ['BP_Americano', 'BP_tournament', 'BP_final', 'FS_Americano', 'FS_tournament', 'FS_personal', 'FS_final',
                     'NP_Americano', 'NP_tournament', 'NP_final'];
const MATCH_FX = {
  F: '=IF(E#="","",IFERROR(""&INDEX(Player_ID!$A:$A,MATCH(E#,Player_ID!$B:$B,0)),""))',
  N: '=IF(OR(C#="Americano",K#="",L#=""),"",IF(K#>L#,"W",IF(K#<L#,"L","D")))',
  O: '=IF(E#="","",IF(C#="Americano",IF(M#="NS",-2,IF(M#="","",IF(M#=1,12,IF(M#=2,10,IF(M#=3,8,IF(M#=4,6,IF(M#=5,5,IF(M#=6,3,IF(M#=7,2,IF(M#=8,1,1)))))))))),IF(C#="Tournament",IF(N#="W",IF(D#="Final",5,IF(D#="Semi",3,IF(D#="Group",1,0))),0),IF(C#="Personal",IF(M#="NS",-2,IF(M#<>"",IF(M#=1,12,IF(M#=2,10,IF(M#=3,8,IF(M#=4,6,IF(M#=5,5,IF(M#=6,3,IF(M#=7,2,IF(M#=8,1,1)))))))),IF(K#="",0,K#))),""))))',
  Q: '=IF($E#="","",IF(COUNTIF($E$2:$E#,$E#)=1,COUNTIF($Q$1:$Q@,">0")+1,""))',
  R: '=IF(E#="","",IF(COUNTIF(Player_ID!$B:$B,E#)>0,"yes","ADD TO Player_ID"))',
};
function fx_(col, r) { return MATCH_FX[col].split('#').join(r).split('@').join(r - 1); }
function matchesInSupabase_() { return PropertiesService.getScriptProperties().getProperty('MATCHES_SOURCE') === 'supabase'; }

// Every live match for a venue, oldest first (cached for this run).
const SB_MATCH_CACHE = {};
function sbMatches_(v) {
  if (SB_MATCH_CACHE[v]) return SB_MATCH_CACHE[v];
  let out = [];
  for (let from = 0; ; from += 1000) {
    const res = UrlFetchApp.fetch(SB_URL + '/rest/v1/matches?select=*&deleted=is.false&venue=eq.' + v +
      '&order=date.asc.nullsfirst,match_id.asc,id.asc&offset=' + from + '&limit=1000', { muteHttpExceptions: true, headers: sbHeaders_() });
    if (res.getResponseCode() >= 300) throw new Error('Reading Supabase matches failed: ' + res.getContentText());
    const page = JSON.parse(res.getContentText());
    out = out.concat(page);
    if (page.length < 1000) break;
  }
  return (SB_MATCH_CACHE[v] = out);
}
function cutoff_() {
  const d = new Date(); d.setDate(d.getDate() - KEEP_DAYS);
  return Utilities.formatDate(d, SS.getSpreadsheetTimeZone(), 'yyyy-MM-dd');
}
function r6_(x) { return Math.round(x * 1e6) / 1e6; }   // sums without float dust
function ymd_(s) { const p = String(s).split('-'); return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])); }

// Rewrites one *_match tab from Supabase rows. Returns [{ id, row, row object }] whose
// Result / Score the sheet still has to work out (written back by writeBack_).
function writeMatchTab_(ss, v, rows, cutoff) {
  const sh = ss.getSheetByName(v + '_match');
  if (!sh) return [];
  const last = sh.getLastRow();
  const roster = [], seen = {};
  const add = function (n) { n = str_(n); if (n && !seen[n]) { seen[n] = true; roster.push(n); } };
  if (last > 1) sh.getRange(2, 5, last - 1, 1).getValues().forEach(function (r) { add(r[0]); });   // today's order first

  const old = [], recent = [];
  rows.forEach(function (r) { (r.date && r.date >= cutoff ? recent : old).push(r); });
  old.forEach(function (r) { add(r.player_name); });
  recent.forEach(function (r) { add(r.player_name); });

  // Older games summed per player / type / result / (finished with a rank or not).
  const groups = {}, byName = {};
  old.forEach(function (r) {
    const rk = Number(r.rank), pos = r.rank !== null && r.rank !== '' && !isNaN(rk) && rk > 0;
    const key = [r.player_name, r.type, r.result || '', pos ? 'p' : 'o'].join('|');
    let g = groups[key];
    if (!g) {
      g = groups[key] = { name: str_(r.player_name), type: r.type, result: r.result || '', pos: pos, n: 0, pf: 0, pa: 0, rank: 0, score: 0 };
      (byName[g.name] = byName[g.name] || []).push(g);
    }
    g.n++; g.pf += num_(r.points_for); g.pa += num_(r.points_against); g.score += num_(r.score);
    if (pos) g.rank += rk;
  });

  const out = [], pending = [];
  const archive = function (name, g) {
    const r = out.length + 2;
    out.push(['ARCHIVE', '', g ? g.type : '', '', name, fx_('F', r), '', '', '', '',
              g ? r6_(g.pf) : '', g ? r6_(g.pa) : '', g && g.pos ? g.rank : '', g ? g.result : '', g ? r6_(g.score) : '',
              g ? g.n + ' game' + (g.n > 1 ? 's' : '') + ' before ' + cutoff : 'Keeps this player\'s place in the rating tabs',
              fx_('Q', r), fx_('R', r), g ? g.n : 0]);
  };
  roster.forEach(function (n) { archive(n, (byName[n] || [])[0]); });                       // 1. one row per player
  roster.forEach(function (n) { (byName[n] || []).slice(1).forEach(function (g) { archive(n, g); }); });   // 2. the rest
  recent.forEach(function (m) {                                                               // 3. last 30 days
    const r = out.length + 2, rk = Number(m.rank);
    const res = m.result !== null ? m.result : fx_('N', r), sc = m.score !== null ? m.score : fx_('O', r);
    out.push([m.match_id, ymd_(m.date), m.type, m.stage || '', m.player_name, fx_('F', r), m.partner || '', m.opp1 || '', m.opp2 || '',
              m.scores || '', m.points_for === null ? '' : m.points_for, m.points_against === null ? '' : m.points_against,
              m.rank === null ? '' : (isNaN(rk) ? m.rank : rk), res, sc, m.notes || '', fx_('Q', r), fx_('R', r), 1]);
    if (m.result === null || m.score === null) pending.push({ id: m.id, row: r, m: m });
  });

  if (last > 1) sh.getRange(2, 1, last - 1, 19).clearContent();
  sh.getRange(1, 19).setValue('Games (auto)');
  if (out.length) sh.getRange(2, 1, out.length, 19).setValues(out);
  return pending;
}

// The sheet worked out Result / Score for new games: store them in Supabase.
function writeBack_(ss, v, pending) {
  if (!pending.length) return;
  const sh = ss.getSheetByName(v + '_match');
  pending.forEach(function (p) {
    const nv = sh.getRange(p.row, 14, 1, 2).getValues()[0];
    sb_('patch', 'matches?id=eq.' + p.id, { result: str_(nv[0]) || null, score: str_(nv[1]) === '' ? null : num_(nv[1]), updated_at: new Date().toISOString() });
  });
}

// COUNTIFS(BP_match!…) → SUMIFS(BP_match!$S:$S, …) in every rating tab, so ARCHIVE rows count as their Games.
function weightFormulas_(ss) {
  let n = 0;
  RATING_TABS.forEach(function (t) {
    const sh = ss.getSheetByName(t);
    if (!sh || sh.getLastRow() < 2) return;
    const rows = sh.getLastRow() - 1, cols = sh.getLastColumn(), fs = sh.getRange(2, 1, rows, cols).getFormulas();
    for (let c = 0; c < cols; c++) {
      let start = -1, run = [];
      const flush = function () { if (run.length) sh.getRange(start + 2, c + 1, run.length, 1).setFormulas(run); start = -1; run = []; };
      for (let i = 0; i < rows; i++) {
        const f = fs[i][c];
        if (f && /COUNTIFS\((BP|FS|NP)_match!/.test(f)) {
          if (start < 0) start = i;
          run.push([f.replace(/COUNTIFS\((BP|FS|NP)_match!/g, 'SUMIFS($1_match!$S:$S,$1_match!')]);
          n++;
        } else flush();
      }
      flush();
    }
  });
  return n;
}

// What every rating tab shows, cell by cell.
function snapshot_(ss) {
  const o = {};
  RATING_TABS.forEach(function (t) { const sh = ss.getSheetByName(t); if (sh) o[t] = sh.getDataRange().getDisplayValues(); });
  return o;
}
function compare_(a, b) {
  const diffs = [];
  Object.keys(a).forEach(function (t) {
    const A = a[t], B = b[t] || [], head = A[0];
    for (let i = 1; i < Math.max(A.length, B.length); i++) {
      const ra = A[i] || [], rb = B[i] || [];
      for (let c = 0; c < Math.max(ra.length, rb.length); c++) {
        if (String(ra[c] || '') !== String(rb[c] || '')) diffs.push(t + ' row ' + (i + 1) + ' (' + (ra[0] || rb[0]) + ') ' + head[c] + ': ' + (ra[c] || '—') + ' → ' + (rb[c] || '—'));
      }
    }
  });
  return diffs;
}

// Fresh copy of the sheet's matches into Supabase (before the switch only).
function reimport_() {
  VENUES.forEach(function (v) {
    const out = sheetMatchRows_(SS, v);
    if (!out) return;
    sb_('delete', 'matches?source=eq.sheet-import&venue=eq.' + v);
    for (let k = 0; k < out.length; k += 500) sb_('post', 'matches', out.slice(k, k + 500));
  });
}

function switch_(ss) {
  const before = snapshot_(ss), cutoff = cutoff_();
  const n = weightFormulas_(ss);
  const pending = {};
  VENUES.forEach(function (v) { pending[v] = writeMatchTab_(ss, v, sbMatches_(v), cutoff); });
  SpreadsheetApp.flush();
  return { diffs: compare_(before, snapshot_(ss)), formulas: n, pending: pending, cutoff: cutoff };
}

function archiveTest() {
  const ui = SpreadsheetApp.getUi();
  if (matchesInSupabase_()) { ui.alert('Already switched.'); return; }
  reimport_();
  const name = 'DPC ratings — archive test ' + Utilities.formatDate(new Date(), SS.getSpreadsheetTimeZone(), 'd MMM HH:mm');
  const copy = SpreadsheetApp.openById(DriveApp.getFileById(SS.getId()).makeCopy(name).getId());
  const r = switch_(copy);
  const props = PropertiesService.getScriptProperties();
  if (r.diffs.length) props.deleteProperty('archiveTestOk'); else props.setProperty('archiveTestOk', String(Date.now()));
  ui.alert('Archive test on a copy\n\n' + r.formulas + ' formulas now count Games. Games before ' + r.cutoff + ' are archived.\n\n' +
    (r.diffs.length ? r.diffs.length + ' numbers changed — NOT safe to switch yet:\n' + r.diffs.slice(0, 15).join('\n') + (r.diffs.length > 15 ? '\n…' : '')
                    : 'Every rating, rank and total is unchanged. Safe to switch for real.') +
    '\n\nTest copy: ' + copy.getUrl());
}

function archiveSwitch() {
  const ui = SpreadsheetApp.getUi(), props = PropertiesService.getScriptProperties();
  if (matchesInSupabase_()) { ui.alert('Already switched.'); return; }
  if (Date.now() - Number(props.getProperty('archiveTestOk') || 0) > 3 * 3600 * 1000) { ui.alert('Run DPC → Archive: test on a copy first (it must come back clean, within the last 3 hours).'); return; }
  if (ui.alert('Switch for real?', 'A backup copy of this sheet is made first. After this, add results on the founder page — the match tabs become a read-only copy of the last ' + KEEP_DAYS + ' days.', ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) return;
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    reimport_();
    const backup = DriveApp.getFileById(SS.getId()).makeCopy('DPC ratings — backup before archive ' + Utilities.formatDate(new Date(), SS.getSpreadsheetTimeZone(), 'd MMM HH:mm'));
    const r = switch_(SS);
    if (r.diffs.length) { ui.alert(r.diffs.length + ' numbers changed — stopped. Restore from the backup: ' + backup.getUrl() + '\n\n' + r.diffs.slice(0, 15).join('\n')); return; }
    VENUES.forEach(function (v) { writeBack_(SS, v, r.pending[v]); });
    props.setProperty('MATCHES_SOURCE', 'supabase');
    VENUES.forEach(function (v) {
      const sh = SS.getSheetByName(v + '_match');
      if (sh) sh.protect().setDescription('Copy of Supabase — add results on the founder page').setWarningOnly(true);
    });
    ui.alert('Switched. Ratings unchanged.\n\nMatch tabs now show the last ' + KEEP_DAYS + ' days plus ARCHIVE rows. Add results on the founder page.\nBackup: ' + backup.getUrl());
  } finally { lock.releaseLock(); }
}

// After the switch: refresh the match tabs from Supabase when something changed (or a day passed).
function syncMatchTabs_() {
  if (!matchesInSupabase_()) return;
  const props = PropertiesService.getScriptProperties(), cutoff = cutoff_();
  VENUES.forEach(function (v) {
    if (!hasTab_(v + '_match')) return;
    const rows = sbMatches_(v);
    const fp = rows.length + '|' + rows.reduce(function (m, r) { return Math.max(m, r.id); }, 0) + '|' + cutoff;
    if (props.getProperty('matchTab_' + v) === fp) return;
    const pending = writeMatchTab_(SS, v, rows, cutoff);
    SpreadsheetApp.flush();
    writeBack_(SS, v, pending);
    pending.forEach(function (p) { const v2 = SS.getSheetByName(v + '_match').getRange(p.row, 14, 1, 2).getValues()[0]; p.m.result = str_(v2[0]) || null; p.m.score = str_(v2[1]) === '' ? null : num_(v2[1]); });
    props.setProperty('matchTab_' + v, fp);
  });
}

// Matches for build_(): from Supabase after the switch, else from the tab. Same { head, rows, col } shape.
function matchTab_(k) {
  if (!matchesInSupabase_()) return hasTab_(k + '_match') ? tab_(k + '_match') : null;
  const head = ['Match ID', 'Date', 'Type', 'Stage', 'Player Name', 'Contact Number', 'Partner', 'Opp 1', 'Opp 2', 'Scores',
                'Points For', 'Points Against', 'Rank', 'Result', 'Score', 'Notes'];
  const pid = tab_('Player_ID'), iN = pid.col('Name'), iP = pid.col('Contact Number'), phone = {};
  pid.rows.forEach(function (r) { if (str_(r[iN])) phone[str_(r[iN])] = d10_(r[iP]); });
  const rows = sbMatches_(k).map(function (m) {
    return [m.match_id, m.date ? ymd_(m.date) : '', m.type, m.stage || '', m.player_name, m.phone || phone[m.player_name] || '',
            m.partner || '', m.opp1 || '', m.opp2 || '', m.scores || '', m.points_for === null ? '' : m.points_for,
            m.points_against === null ? '' : m.points_against, m.rank === null ? '' : m.rank, m.result || '', m.score === null ? '' : m.score, m.notes || ''];
  });
  return { head: head, rows: rows, col: function (label) { const l = label.toLowerCase(); return head.findIndex(function (h) { return h.toLowerCase().indexOf(l) === 0; }); } };
}
