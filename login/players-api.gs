// ============================================================
//  Delhi//PadelCollective — Players API (login / register)
//  Bound to the Players sheet ("Data" tab). Deployed as a web app (Anyone).
//
//  Forgot password: a player can only set a new password after an admin clears
//  their Password cell (column C) in Data — they message DPC, you clear it.
//
//  Login also returns `key`, the player's dashboard key (HMAC of their 10-digit
//  number with the DASH_SECRET Script Property — the same value as in the Ratings
//  script). The Dashboard needs it to read their data.
//
//  POST { action: 'wrapped', phone } → Wrapped without a password, by number alone.
//  Works for registered players, anyone on the player list, and League players (League tab), registered or not.
//  Returns first name and stats to look at, never the key or phone, so it can't log in,
//  change a password or add games. 200 unknown numbers in an hour pauses it, so nobody
//  can run through lists of numbers.
//
//  A reset request on a locked account emails the script owner.
//
//  POST { action: 'visit', phone } → one row per player per day in the
//  Dashboard_Visits tab (Date, Phone, Name, First open). The Dashboard sends it
//  on every open, so this shows who opens it each day.
// ============================================================
const TAB = 'Data';
const VISITS_TAB = 'Dashboard_Visits';
const LEAGUE_TAB = 'League';   // Phone, Name (as on the League page): everyone who played a League match

const C = {
  PHONE:        1,  // A
  NAME:         2,  // B
  PASSWORD:     3,  // C
  JOINING_DATE: 4,  // D
};

function doGet(e) {
  return respond({ success: false, message: 'Unknown action' });
}

function doPost(e) {
  const body   = JSON.parse(e.postData.contents);
  const action = body.action;
  if (action === 'login')          return respond(login(body.phone, body.password));
  if (action === 'register')       return respond(register(body));
  if (action === 'updatePassword') return respond(updatePassword(body.phone, body.newPassword));
  if (action === 'wrapped')        return respond(wrapped(body.phone));
  if (action === 'visit')          return respond(visit(body.phone));
  return respond({ success: false, message: 'Unknown action' });
}

function respond(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

// LOGIN
function login(phone, password) {
  if (!phone || !password)
    return { success: false, message: 'Phone and password required' };

  // One number can sit in two rows typed differently (+91 / plain), so any of them may match.
  const rows = rowsFor(phone), hash = hashPassword(password);
  if (!rows.length) return { success: false, message: 'Phone number not found. Please register first.' };
  const row = rows.find(function (r) { return String(r[C.PASSWORD - 1]).trim() === hash; });
  if (row) return { success: true, player: buildPlayerObj(row), key: dashKey(row[C.PHONE - 1]) };
  return { success: false, message: rows.some(function (r) { return String(r[C.PASSWORD - 1]).trim().length === 64; })
    ? 'Incorrect password.' : 'Account not registered yet. Please register first.' };
}

// REGISTER
// Only works if phone is pre-added to the sheet by admin

  function register(body) {

  const { name, password } = body;
  const phone = String(body.phone || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');   // saved as 98xxxxxxxx

  if (!phone || !name || !password) {
    return {
      success: false,
      message: 'Phone, name, and password are required.'
    };
  }

  if (phone.length < 8) return { success: false, message: 'Check the phone number.' };

  if (password.length < 8) {
    return {
      success: false,
      message: 'Password must be at least 8 characters.'
    };
  }

  const sheet = getSheet();

  // CHECK IF PHONE ALREADY EXISTS
  if (rowsFor(phone).length) return { success: false, message: 'This number is already registered. Please log in.' };

  // CREATE NEW USER
  const joiningDate = new Date().toLocaleDateString(
    'en-IN',
    {
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    }
  );

  sheet.appendRow([
    phone,
    name,
    hashPassword(password),
    joiningDate
  ]);

  return {
    success: true,
    message: `Welcome to DPC, ${name}!`,
    player: {
      phone,
      name,
      joiningDate
    }
  };
}

// UPDATE PASSWORD
function updatePassword(phone, newPassword) {
  if (!phone || !newPassword)
    return { success: false, message: 'Phone and new password required.' };
  if (newPassword.length < 8)
    return { success: false, message: 'Password must be at least 8 characters.' };

  const sheet = getSheet();
  const data  = sheet.getDataRange().getValues();
  // Only after an admin has cleared the old password (in every row with this number),
  // so nobody can take over an account with just a phone number.
  const locked = rowsFor(phone).find(function (r) { return String(r[C.PASSWORD - 1]).trim(); });
  for (let i = 1; i < data.length; i++) {
    if (ten(phone).length < 8 || ten(data[i][C.PHONE - 1]) !== ten(phone)) continue;
    if (locked) {
      tellAdmin(locked);
      return { success: false, message: 'To reset your password, message DPC on WhatsApp first. We\'ll unlock it, then try again here.' };
    }
    sheet.getRange(i + 1, C.PASSWORD).setValue(hashPassword(newPassword));
    return { success: true, message: 'Password updated.' };
  }
  return { success: false, message: 'Player not found.' };
}

// One email per player every 6 hours. A failed email never breaks the reply.
function tellAdmin(row) {
  const cache = CacheService.getScriptCache(), k = 'reset:' + ten(row[C.PHONE - 1]);
  if (cache.get(k)) return;
  cache.put(k, '1', 21600);
  try {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'DPC password reset: ' + row[C.NAME - 1],
      row[C.NAME - 1] + ' (' + row[C.PHONE - 1] + ') asked to reset their password.\n\n' +
      'Check it is really them on WhatsApp from this number, then clear their Password cell (column C) in the Data tab, in every row with this number, and ask them to set a new one straight away.');
  } catch (e) { console.error(e); }
}

// WRAPPED WITHOUT A PASSWORD — view only
function wrapped(phone) {
  const p = ten(phone);
  if (p.length < 8) return { success: false, message: 'Enter your phone number.' };
  const cache = CacheService.getScriptCache(), k = 'unknown:' + Math.floor(Date.now() / 36e5), miss = Number(cache.get(k) || 0);
  if (miss >= 200) return { success: false, message: 'Too many tries right now. Please log in, or try again in an hour.' };

  // Not registered on the site is fine: anyone on the player list (Player_ID) with this number has a dashboard row.
  const row = rowsFor(phone)[0], key = dashKey(row ? row[C.PHONE - 1] : p);
  const res = UrlFetchApp.fetch('https://zruqzybdpniofxbcwuat.supabase.co/rest/v1/rpc/dashboard_for', {
    method: 'post', contentType: 'application/json',
    headers: { apikey: 'sb_publishable_O5kl7By_s23gMXNULck-yw_cksU-9Oy' },
    payload: JSON.stringify({ k: key })
  });
  const me = JSON.parse(res.getContentText()) || {};
  const league = leagueName(p);
  if (!row && !me.player && !league) {
    cache.put(k, String(miss + 1), 3600);
    return { success: false, message: 'We can\'t find that number. Use the one you play with us on, or message DPC.' };
  }
  if (me.player) delete me.player.phone;
  return { success: true, name: String(row ? row[C.NAME - 1] : me.player ? me.player.name : league).trim().split(/\s+/)[0], player: me.player || null, matches: me.matches || [],
    league: league, registered: !!row, code: hashPassword('wrapped:' + key).slice(0, 32),   // code: counts opens (supabase/wrap-opens.sql)
    share: me.player ? hashPassword('wrapped:' + key).slice(0, 32) : null };   // code for their view-only share link (supabase/wrapped-share.sql)
}

// DASHBOARD VISIT — first open of the day per player; later opens that day are skipped.
function visit(phone) {
  if (!phone) return { success: false, message: 'Phone required' };
  const row = rowsFor(phone)[0];
  if (!row) return { success: false, message: 'Player not found' };   // only registered players are logged

  const ss = SpreadsheetApp.getActiveSpreadsheet(), tz = ss.getSpreadsheetTimeZone(), now = new Date();
  const today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    let log = ss.getSheetByName(VISITS_TAB);
    if (!log) { log = ss.insertSheet(VISITS_TAB); log.appendRow(['Date', 'Phone', 'Name', 'First open']); }
    // Rows are appended in time order, so today's are at the bottom.
    const last = log.getLastRow(), n = Math.min(last - 1, 1000);
    const recent = n > 0 ? log.getRange(last - n + 1, 1, n, 2).getDisplayValues() : [];
    for (let i = recent.length - 1; i >= 0 && recent[i][0] === today; i--)
      if (ten(recent[i][1]) === ten(phone)) return { success: true, logged: false };
    // Plain text, so Sheets doesn't turn the date into a locale date the check above can't match.
    log.getRange(last + 1, 1, 1, 4).setNumberFormat('@')
      .setValues([[today, String(row[C.PHONE - 1]), row[C.NAME - 1], Utilities.formatDate(now, tz, 'HH:mm')]]);
    return { success: true, logged: true };
  } finally {
    lock.releaseLock();
  }
}

// Run by hand once: makes Google ask for every permission this script needs, then proves they work.
function askPermission() {
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  UrlFetchApp.fetch('https://zruqzybdpniofxbcwuat.supabase.co', { muteHttpExceptions: true });
  MailApp.getRemainingDailyQuota();
  console.log('ALL GOOD. Now deploy a new version.');
}

// HELPERS
function getSheet() {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TAB);
}

function rowsFor(phone) {
  const p = ten(phone);
  return p.length < 8 ? [] : getSheet().getDataRange().getValues().slice(1).filter(function (r) { return ten(r[C.PHONE - 1]) === p; });
}

// The player's name on the League page, or '' if they didn't play.
function leagueName(p) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LEAGUE_TAB);
  const row = sheet && sheet.getDataRange().getValues().slice(1).find(function (r) { return ten(r[0]) === p; });
  return row ? String(row[1]).trim() : '';
}

function buildPlayerObj(row) {
  return {
    phone:       String(row[C.PHONE - 1]),
    name:        row[C.NAME - 1],
    joiningDate: row[C.JOINING_DATE - 1],
  };
}

function dashKey(phone) {
  const secret = PropertiesService.getScriptProperties().getProperty('DASH_SECRET');
  if (!secret) throw new Error('Set the DASH_SECRET Script Property');
  const d = String(phone).replace(/\D/g, ''), ten = d.length > 10 ? d.slice(-10) : d;
  return Utilities.computeHmacSha256Signature(ten, secret)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

// Numbers are compared by their last 10 digits, so +91, 0, spaces and dashes never matter.
function ten(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function hashPassword(password) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(password)
  );
  return bytes.map(b => ('0' + (b & 0xFF).toString(16)).slice(-2)).join('');
}
