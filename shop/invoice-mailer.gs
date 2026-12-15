// ============================================================
//  DPL merch: payment \u2192 GST invoice email
//
//  Razorpay calls this web app on every payment (webhook "payment.captured").
//  It then:
//    1. reads the payment (checked with Razorpay's API too if RZP keys are set)
//    2. finds the customer's order in Supabase merch_orders (by phone, then email) and marks it paid
//    3. makes a GST invoice PDF numbered DPCM-0001, DPCM-0002, ...
//    4. emails it to the customer (copy to hello@padelcollectiveindia.com)
//    5. logs everything in the "DPL Merch Payments" Google Sheet
//
//  SETUP (once):
//   a. script.google.com \u2192 New project \u2192 paste this file. Sign in as the account that can send
//      from hello@padelcollectiveindia.com (that account itself, or one with it as a "Send mail as" alias).
//   b. Project Settings (gear) \u2192 Script Properties \u2192 add:
//        RZP_KEY_ID          optional: Razorpay LIVE key id (rzp_live_\u2026)
//        RZP_KEY_SECRET      optional: Razorpay LIVE key secret (skip both if you don't have the secret)
//        SUPABASE_URL        https://zruqzybdpniofxbcwuat.supabase.co
//        SUPABASE_SERVICE_KEY  Supabase \u2192 Project Settings \u2192 API \u2192 service_role key
//        WEBHOOK_KEY         any long random text you make up (also goes in the webhook URL)
//   c. Run setup() once from the editor and allow the permissions it asks for.
//   d. Deploy \u2192 New deployment \u2192 Web app \u2192 Execute as: Me, Who has access: Anyone \u2192 Deploy. Copy the URL.
//   e. Razorpay (Live) \u2192 Account & Settings \u2192 Webhooks \u2192 Add new webhook:
//        URL:    <web app URL>?key=<your WEBHOOK_KEY>
//        Events: payment.captured
//      (Razorpay asks for its own "secret" too; any text is fine, this script doesn't use it.)
//   f. Run testInvoice() once to email yourself a sample invoice.
// ============================================================

const SELLER = {
  name: 'Rebound Rally Pvt Ltd',
  brand: 'Delhi Padel League',
  address: '79, Sunder Nagar, Lodhi Road, Delhi-110003',
  phone: '+91 9211264111',
  gstin: '07AANCR6880R1Z7',
  state: '07-Delhi',
  email: 'hello@padelcollectiveindia.com',
};
const PRODUCT = { name: 'The League Quarter Zip', hsn: '6110', price: 2000, gstRate: 5 };   // price includes GST
const PREFIX = 'DPCM-';
const SHEET_NAME = 'DPL Merch Payments';

function props_() { return PropertiesService.getScriptProperties(); }
function prop_(k) { const v = props_().getProperty(k); if (!v) throw new Error('Missing Script Property ' + k); return v; }

// ---------- webhook ----------
function doPost(e) {
  try {
    if (e && e.parameter && e.parameter.notify) return out_(addToWaitlist_(e.postData && e.postData.contents));
    if (!e || !e.parameter || e.parameter.key !== prop_('WEBHOOK_KEY')) return out_('forbidden');
    const body = JSON.parse(e.postData.contents);
    if (body.event !== 'payment.captured') return out_('ignored');
    const ent = body.payload && body.payload.payment && body.payload.payment.entity;
    if (!ent || !ent.id) return out_('no payment');
    handlePayment_(ent.id, ent);
    return out_('ok');
  } catch (err) {
    console.error(err);
    try { MailApp.sendEmail(SELLER.email, 'DPL merch: webhook error', String(err && err.stack || err)); } catch (e2) {}
    return out_('error');   // Razorpay retries non-2xx, but Apps Script always answers 200; errors are emailed instead
  }
}
function out_(t) { return ContentService.createTextOutput(t); }
// A quarter zip total: 1 to 5 at full price, or at 10% off with the SEASON1 code.
function merchAmount_(paid) {
  return paid > 0 && [PRODUCT.price, PRODUCT.price * 0.9].some(function (u) { return paid <= u * 5 && paid % u === 0; });
}

function handlePayment_(paymentId, entity) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = sheet_();
    if (sheet.createTextFinder(paymentId).matchEntireCell(true).findNext()) return;   // already handled

    // 1. confirm with Razorpay (API check only if keys are set; otherwise trust the webhook, which is guarded by WEBHOOK_KEY)
    const p = (props_().getProperty('RZP_KEY_SECRET') && rzp_('payments/' + paymentId)) || entity;
    if (p.status !== 'captured') return;
    const paid = p.amount / 100;
    const phone = String(p.contact || '').replace(/\D/g, '').slice(-10);
    const email = String(p.email || '').trim();

    // 2. only quarter zip payments: the amount must be a merch total AND match a recent website order.
    //    Anything else (game fees, other payments) is ignored: no invoice, no email, no log.
    if (!merchAmount_(paid)) return;
    const order = findOrder_(phone, email);
    if (!order) {
      MailApp.sendEmail(SELLER.email, `DPL merch: check payment ${paymentId}`,
        `Payment \u20b9${paid} from ${(p.notes && (p.notes.name || p.notes.Name)) || 'unknown'} (${phone || 'no phone'}, ${email || 'no email'}) ` +
        `looks like a quarter zip amount but matches no website order (by phone/email). No invoice was sent.\n` +
        `If it IS a quarter zip order, reply to Claude with these details to invoice it by hand; if it's a game payment, ignore this.`);
      return;
    }
    const items = order ? order.items : [{ size: '\u2014', qty: Math.max(1, Math.round(paid / PRODUCT.price)) }];
    const qty = items.reduce((a, i) => a + Number(i.qty || 0), 0);
    const name = (order && order.name) || (p.notes && (p.notes.name || p.notes.Name)) || 'Customer';
    const pin = (order && order.pin) || '';
    const interstate = order && order.delivery === 'delivery' && pin && !/^11/.test(pin);
    const mismatch = order && Number(order.total) !== paid;

    // 3. invoice number
    const n = Number(props_().getProperty('NEXT_INVOICE') || '1');
    props_().setProperty('NEXT_INVOICE', String(n + 1));
    const invoiceNo = PREFIX + String(n).padStart(4, '0');

    const inv = { invoiceNo, date: new Date(), paymentId, paid, name, phone, email: email || (order && order.email) || '',
                  ref: order ? order.ref : '', delivery: order ? order.delivery : 'pickup', address: order ? order.address : '', pin,
                  items, qty, interstate };
    const pdf = invoicePdf_(inv);

    if (order) { markPaid_(order.id, paymentId, invoiceNo); try { takeStock_(items); } catch (e) {} try { syncOrders(); } catch (e) {} }

    // 4. email
    const to = inv.email;
    if (to) {
      const opts = { name: SELLER.brand, attachments: [pdf], bcc: SELLER.email, htmlBody: emailHtml_(inv), replyTo: SELLER.email };
      if (GmailApp.getAliases().indexOf(SELLER.email) >= 0) opts.from = SELLER.email;
      GmailApp.sendEmail(to, `Your DPL order is confirmed \u00b7 Invoice ${invoiceNo}`, emailText_(inv), opts);
    }
    if (!to || !order || mismatch) {
      MailApp.sendEmail(SELLER.email, `DPL merch: check payment ${paymentId}`,
        `Payment \u20b9${paid} from ${name} (${phone || 'no phone'}, ${email || 'no email'}).\n` +
        (!order ? 'No matching website order found (match by phone/email failed).\n' : '') +
        (mismatch ? `Website order ${order.ref} total was \u20b9${order.total}, paid \u20b9${paid}.\n` : '') +
        (!to ? 'No customer email, invoice not sent; it is attached here.\n' : ''),
        { attachments: [pdf] });
    }

    // 5. log
    sheet.appendRow([new Date(), invoiceNo, paymentId, paid, name, phone, inv.email, inv.ref,
      items.map(i => `${i.size} \u00d7 ${i.qty}`).join(', '), inv.delivery, [inv.address, pin].filter(String).join(' '),
      to ? 'emailed' : 'NOT emailed', mismatch ? 'AMOUNT MISMATCH' : (order ? 'matched' : 'NO ORDER')]);
  } finally {
    lock.releaseLock();
  }
}

// ---------- Razorpay + Supabase ----------
function rzp_(path) {
  const r = UrlFetchApp.fetch('https://api.razorpay.com/v1/' + path, {
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(prop_('RZP_KEY_ID') + ':' + prop_('RZP_KEY_SECRET')) },
    muteHttpExceptions: true,
  });
  if (r.getResponseCode() !== 200) throw new Error('Razorpay ' + r.getResponseCode() + ': ' + r.getContentText());
  return JSON.parse(r.getContentText());
}
function sb_(method, path, payload) {
  const key = prop_('SUPABASE_SERVICE_KEY');
  const r = UrlFetchApp.fetch(prop_('SUPABASE_URL') + '/rest/v1/' + path, {
    method, contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: key, Authorization: 'Bearer ' + key, Prefer: 'return=representation' },
    payload: payload ? JSON.stringify(payload) : undefined,
  });
  if (r.getResponseCode() >= 300) throw new Error('Supabase ' + r.getResponseCode() + ': ' + r.getContentText());
  return JSON.parse(r.getContentText() || '[]');
}
function findOrder_(phone, email) {
  const since = new Date(Date.now() - 3 * 864e5).toISOString();   // only orders started in the last 3 days
  const tryQ = q => sb_('get', 'merch_orders?status=eq.awaiting_payment&created_at=gte.' + encodeURIComponent(since) + '&' + q + '&order=created_at.desc&limit=1')[0];
  return (phone && tryQ('phone=eq.' + encodeURIComponent(phone))) || (email && tryQ('email=ilike.' + encodeURIComponent(email))) || null;
}
function markPaid_(id, paymentId, invoiceNo) {
  sb_('patch', 'merch_orders?id=eq.' + id, { status: 'paid', notes: `Razorpay ${paymentId} \u00b7 Invoice ${invoiceNo}` });
}

// ---------- invoice ----------
function money_(n) { return '\u20b9' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function invoicePdf_(inv) {
  const rate = PRODUCT.gstRate / 100;
  const unitTaxable = inv.paid / (inv.qty || 1) / (1 + rate);   // from what was paid, so discount codes show right
  const rows = inv.items.map((i, k) => {
    const taxable = unitTaxable * i.qty;
    return `<tr><td>${k + 1}</td><td>${PRODUCT.name}${i.size && i.size !== '\u2014' ? ' \u2013 ' + i.size : ''}</td><td class="c">${PRODUCT.hsn}</td><td class="c">${i.qty}</td><td class="r">${money_(unitTaxable)}</td><td class="r">${money_(taxable)}</td></tr>`;
  }).join('') + `<tr><td>${inv.items.length + 1}</td><td>DPL Towel (free with quarter zip)</td><td class="c">6302</td><td class="c">${inv.qty}</td><td class="r">${money_(0)}</td><td class="r">${money_(0)}</td></tr>`;
  const taxableTotal = inv.paid / (1 + rate);
  const gst = inv.paid - taxableTotal;
  const taxRows = inv.interstate
    ? `<tr><td>IGST @ ${PRODUCT.gstRate}%</td><td class="r">${money_(gst)}</td></tr>`
    : `<tr><td>CGST @ ${PRODUCT.gstRate / 2}%</td><td class="r">${money_(gst / 2)}</td></tr><tr><td>SGST @ ${PRODUCT.gstRate / 2}%</td><td class="r">${money_(gst / 2)}</td></tr>`;
  const place = inv.interstate ? `PIN ${inv.pin}` : '07-Delhi';
  const html = `<html><head><style>
    body{font-family:Arial,sans-serif;font-size:11px;color:#222;margin:28px}
    h1{font-size:16px;margin:0 0 4px} .c{text-align:center} .r{text-align:right}
    table{width:100%;border-collapse:collapse;margin-top:12px} th,td{border:1px solid #bbb;padding:6px}
    th{background:#1f5136;color:#fff;font-weight:600;text-align:left} .muted{color:#666}
    .tot td{font-weight:700;font-size:12px}
  </style></head><body>
    <table style="border:0"><tr><td style="border:0"><h1>Tax Invoice</h1><b>${SELLER.name}</b> \u00b7 ${SELLER.brand}<br>${SELLER.address}<br>Phone ${SELLER.phone} \u00b7 ${SELLER.email}<br>GSTIN ${SELLER.gstin} \u00b7 State ${SELLER.state}</td>
      <td style="border:0" class="r">Invoice No. <b>${inv.invoiceNo}</b><br>Date ${Utilities.formatDate(inv.date, 'Asia/Kolkata', 'dd/MM/yyyy')}<br>Place of supply ${place}<br>Payment ${inv.paymentId}${inv.ref ? '<br>Order ' + inv.ref : ''}</td></tr></table>
    <table><tr><th>Bill to / Ship to</th></tr><tr><td><b>${inv.name}</b><br>${inv.phone ? 'Phone ' + inv.phone + '<br>' : ''}${inv.email ? inv.email + '<br>' : ''}${inv.delivery === 'delivery' ? (inv.address + ' ' + inv.pin) : 'Pickup at a DPC game'}</td></tr></table>
    <table><tr><th>#</th><th>Item</th><th>HSN</th><th>Qty</th><th>Rate (excl. GST)</th><th>Taxable value</th></tr>${rows}</table>
    <table style="width:50%;margin-left:50%"><tr><td>Taxable value</td><td class="r">${money_(taxableTotal)}</td></tr>${taxRows}
      <tr class="tot"><td>Total (paid)</td><td class="r">${money_(inv.paid)}</td></tr></table>
    <p class="muted" style="margin-top:18px">Paid online via Razorpay. This is a computer-generated invoice and does not need a signature.</p>
  </body></html>`;
  return Utilities.newBlob(html, 'text/html', inv.invoiceNo + '.html').getAs('application/pdf').setName(inv.invoiceNo + '.pdf');
}

function emailText_(inv) {
  return `Hi ${inv.name.split(' ')[0]},\n\nThank you! Your payment of ${money_(inv.paid)} is received.\n` +
    `Order: ${inv.items.map(i => `${PRODUCT.name} \u2013 ${i.size} \u00d7 ${i.qty}`).join(', ')} + free DPL towel\n` +
    (inv.delivery === 'delivery' ? (/^11/.test(inv.pin) ? 'Delivery: today, same day in Delhi.\n' : 'Delivery: within 5 business days.\n') : 'Pickup: at your next DPC game. We\'ll WhatsApp you when it\'s ready.\n') +
    `Your GST invoice ${inv.invoiceNo} is attached.\n\nDelhi Padel League\n${SELLER.email}`;
}
function emailHtml_(inv) {
  const items = inv.items.map(i => `<li>${PRODUCT.name} \u2013 ${i.size} \u00d7 ${i.qty}</li>`).join('');
  const when = inv.delivery === 'delivery' ? (/^11/.test(inv.pin) ? 'Delivered <b>today</b> (same day in Delhi).' : 'Delivered within <b>5 business days</b>.') : 'Pick it up at your <b>next DPC game</b>. We\'ll WhatsApp you when it\'s ready.';
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1c1c1a;max-width:520px">
    <p style="font-size:18px;font-weight:700;margin:0 0 12px">Your order is confirmed.</p>
    <p>Hi ${inv.name.split(' ')[0]}, thank you! We've received your payment of <b>${money_(inv.paid)}</b>.</p>
    <ul>${items}<li>DPL Towel \u2013 free</li></ul>
    <p>${when}</p>
    <p>Your GST invoice <b>${inv.invoiceNo}</b> is attached.</p>
    <p style="color:#666;font-size:12px">Delhi Padel League \u00b7 ${SELLER.name}<br>${SELLER.email}</p></div>`;
}

// ---------- sheet + helpers ----------
function sheet_() {
  let id = props_().getProperty('SHEET_ID');
  let ss = id ? SpreadsheetApp.openById(id) : null;
  if (!ss) {
    ss = SpreadsheetApp.create(SHEET_NAME);
    props_().setProperty('SHEET_ID', ss.getId());
    ss.getActiveSheet().appendRow(['Time', 'Invoice', 'Payment ID', 'Amount', 'Name', 'Phone', 'Email', 'Order ref', 'Items', 'Delivery', 'Address', 'Email status', 'Match']);
    ss.getActiveSheet().setFrozenRows(1);
  }
  return ss.getActiveSheet();
}
function setup() {
  ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'WEBHOOK_KEY'].forEach(prop_);
  const s = sheet_();
  if (!props_().getProperty('NEXT_INVOICE')) props_().setProperty('NEXT_INVOICE', '1');
  GmailApp.getAliases();
  console.log('Ready. Log sheet: ' + s.getParent().getUrl() + ' \u00b7 next invoice ' + PREFIX + String(props_().getProperty('NEXT_INVOICE')).padStart(4, '0'));
}
// Emails a sample invoice to hello@ without using a real number or touching Supabase.
function testInvoice() {
  const inv = { invoiceNo: 'DPCM-SAMPLE', date: new Date(), paymentId: 'pay_TEST', paid: 4000, name: 'Sample Customer', phone: '9999999999',
                email: SELLER.email, ref: 'DPC-SAMPLE', delivery: 'delivery', address: '12 Sample Lane, Hauz Khas, New Delhi', pin: '110016',
                items: [{ size: 'M', qty: 1 }, { size: 'L', qty: 1 }], qty: 2, interstate: false };
  GmailApp.sendEmail(SELLER.email, 'DPL merch: sample invoice', emailText_(inv), { htmlBody: emailHtml_(inv), attachments: [invoicePdf_(inv)], name: SELLER.brand });
  console.log('Sample sent to ' + SELLER.email);
}

// ---------- Orders tab: a copy of every Supabase merch_orders row ----------
// Run syncOrders() once to fill it, then syncEvery5Min() once to keep it fresh automatically.
function syncOrders() {
  const rows = sb_('get', 'merch_orders?select=*&order=created_at.desc');
  const ss = sheet_().getParent();
  const tab = ss.getSheetByName('Orders') || ss.insertSheet('Orders');
  const sizes = items => (items || []).map(i => i.size + ' x ' + i.qty).join(', ');
  const data = [['Created', 'Order ref', 'Status', 'Name', 'Phone', 'Email', 'Items', 'Qty', 'Total', 'Delivery', 'Address', 'PIN', 'Notes']]
    .concat(rows.map(r => [new Date(r.created_at), r.ref, r.status, r.name, r.phone, r.email, sizes(r.items),
      (r.items || []).reduce((a, i) => a + Number(i.qty || 0), 0), r.total, r.delivery, r.address, r.pin, r.notes]));
  tab.clearContents();
  tab.getRange('E:E').setNumberFormat('@');   // keep phone numbers as text
  tab.getRange(1, 1, data.length, data[0].length).setValues(data);
  tab.setFrozenRows(1);
  console.log(rows.length + ' orders copied to ' + ss.getUrl() + ' (Orders tab)');
}
function syncEvery5Min() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncOrders').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncOrders').timeBased().everyMinutes(5).create();
  console.log('Orders tab will refresh every 5 minutes.');
}

// ---------- Stock tab: the website reads it (doGet), each paid order takes from it ----------
// Edit the "Left" column by hand any time (restock, offline sales). The website shows it within a minute.
const START_STOCK = { XS: 0, S: 12, M: 16, L: 20, XL: 0, XXL: 0 };
function stockTab_() {
  const ss = sheet_().getParent();
  let tab = ss.getSheetByName('Stock');
  if (!tab) {
    tab = ss.insertSheet('Stock');
    tab.getRange(1, 1, 1, 2).setValues([['Size', 'Left']]);
    tab.getRange(2, 1, 6, 2).setValues(Object.keys(START_STOCK).map(k => [k, START_STOCK[k]]));
    tab.setFrozenRows(1);
  }
  return tab;
}
function readStock_() {
  const out = {};
  stockTab_().getDataRange().getValues().slice(1).forEach(r => { if (r[0]) out[String(r[0]).trim()] = Math.max(0, Number(r[1]) || 0); });
  return out;
}
function takeStock_(items) {
  const tab = stockTab_(), rows = tab.getDataRange().getValues();
  items.forEach(i => {
    const k = rows.findIndex((r, n) => n > 0 && String(r[0]).trim() === i.size);
    if (k > 0) { rows[k][1] = Math.max(0, Number(rows[k][1]) - Number(i.qty || 0)); tab.getRange(k + 1, 2).setValue(rows[k][1]); }
  });
}
function doGet() {
  return ContentService.createTextOutput(JSON.stringify(readStock_())).setMimeType(ContentService.MimeType.JSON);
}

// ---------- Waitlist tab: "Notify me" requests for sold-out sizes (sent by the shop page) ----------
function addToWaitlist_(raw) {
  const d = JSON.parse(raw || '{}');
  const size = String(d.size || '').trim().slice(0, 5), contact = String(d.contact || '').trim().slice(0, 120);
  if (!(size in START_STOCK) || !/^(\S+@\S+\.\S+|[0-9+ ]{10,15})$/.test(contact)) return 'invalid';
  const ss = sheet_().getParent();
  let tab = ss.getSheetByName('Waitlist');
  if (!tab) { tab = ss.insertSheet('Waitlist'); tab.appendRow(['Time', 'Size', 'Phone or email']); tab.setFrozenRows(1); tab.getRange('C:C').setNumberFormat('@'); }
  tab.appendRow([new Date(), size, contact]);
  return 'ok';
}
