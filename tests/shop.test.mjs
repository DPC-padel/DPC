// DPL shop: the SEASON1 discount (totals, GST, payment links) and which payments get a GST invoice.
import { readFileSync } from "node:fs";
import { ROOT, loadFns, suite, test, ok, eq } from "./lib/harness.mjs";

const shop = readFileSync(ROOT + "shop/shop.js", "utf8");
const cut = (s, from, to) => s.slice(s.indexOf(from), s.indexOf(to));
const S = new Function(cut(shop, "const PRODUCTS", "const FREEBIE") + cut(shop, "const PAY_LINK =", "const MAX_PER_ORDER") +
  "\nreturn { PRODUCTS, PAY_LINK, PAY_LINKS, CODES, CODE_LINKS, payLinkFor };")();
const PRICE = S.PRODUCTS[0].price;

// totals() from the checkout page, with a bag of n quarter zips and a code
const totalsFor = (n, code) => loadFns("shop/checkout.html", ["totals"],
  `var CODE = ${JSON.stringify(code)}, CODES = ${JSON.stringify(S.CODES)}, SHIPPING = { courier: 0, freeOver: 0 };
   var Bag = { subtotal: () => ${PRICE * n}, lines: () => [{ p: { price: ${PRICE} }, total: ${PRICE * n} }] };`).totals("pickup");

suite("Shop · SEASON1 discount");

test("SEASON1 is 10% off", () => eq(S.CODES.SEASON1, 10));
test("one quarter zip: ₹2,000 − ₹200 = ₹1,800, GST inside ₹86", () => {
  eq(totalsFor(1, "SEASON1"), { sub: 2000, off: 200, ship: 0, total: 1800, gst: 86 });
});
test("no code: full price, GST ₹95", () => eq(totalsFor(1, ""), { sub: 2000, off: 0, ship: 0, total: 2000, gst: 95 }));
test("GST is 5% of the price paid (inclusive) for every quantity", () => {
  for (let n = 1; n <= 5; n++) for (const code of ["", "SEASON1"]) {
    const t = totalsFor(n, code);
    eq(t.gst, Math.round(t.total * 5 / 105), `${n} with "${code}"`);
  }
});

suite("Shop · payment links");

test("full price: every total from 1 to 5 has its own link", () => {
  for (let n = 1; n <= 5; n++) ok(/^https:\/\/rzp\.io\//.test(S.payLinkFor(PRICE * n, "")), "no link for " + PRICE * n);
});
test("SEASON1 on one quarter zip goes to the ₹1,800 link", () => eq(S.payLinkFor(1800, "SEASON1"), "https://rzp.io/rzp/KbMAnPW"));
test("SEASON1 never falls back to a full-price link", () => {
  for (let n = 2; n <= 5; n++) {
    const link = S.payLinkFor(PRICE * n * 0.9, "SEASON1");
    ok(!Object.values(S.PAY_LINKS).includes(link) && link !== S.PAY_LINK, `₹${PRICE * n * 0.9} would charge full price`);
  }
});
test("discount links are only for discounted totals", () => {
  for (const t of Object.keys(S.CODE_LINKS)) ok(+t % (PRICE * 0.9) === 0 && +t <= PRICE * 0.9 * 5, t);
  ok(!Object.keys(S.CODE_LINKS).some(t => S.PAY_LINKS[t]), "a total has both a full-price and a discount link");
});
test("discount links aren't the same page as a full-price link", () => {
  for (const l of Object.values(S.CODE_LINKS).filter(Boolean)) ok(!Object.values(S.PAY_LINKS).includes(l), l);
});

suite("Shop · invoices");

const M = loadFns("shop/invoice-mailer.gs", ["merchAmount_", "money_", "invoicePdf_"],
  `var PRODUCT = { name: 'The League Quarter Zip', hsn: '6110', price: 2000, gstRate: 5 };
   var SELLER = { name: 'S', brand: 'B', address: 'A', phone: 'P', email: 'E', gstin: 'G', state: '07-Delhi' };
   var Utilities = { formatDate: () => '15/12/2026', newBlob: h => ({ getAs: () => ({ setName: () => h }) }) };
   var HtmlService = { createHtmlOutput: h => ({ getAs: () => ({ setName: () => h, getDataAsString: () => h }), getContent: () => h }) };`);
test("full-price and SEASON1 totals get an invoice", () => {
  for (const p of [2000, 4000, 6000, 8000, 10000, 1800, 3600, 5400, 7200, 9000]) ok(M.merchAmount_(p), "₹" + p);
});
test("game fees and other amounts don't", () => {
  for (const p of [0, 500, 900, 1000, 1500, 1900, 2200, 2500, 12000, 10800, -2000]) ok(!M.merchAmount_(p), "₹" + p);
});
const inv = (paid, qty) => String(M.invoicePdf_({ invoiceNo: "DPCM-0001", date: new Date(), paymentId: "pay_x", paid, name: "N", phone: "", email: "",
  ref: "", delivery: "pickup", address: "", pin: "", items: [{ size: "M", qty }], qty, interstate: false }));
const cell = (h, label) => (h.match(new RegExp(label + "</td><td class=\"r\">₹([\\d,.]+)")) || [])[1];
test("a SEASON1 invoice prices the zip at what was paid", () => {
  const h = inv(1800, 1);
  ok(h.includes("₹1,714.29"), "rate should be ₹1,714.29 excl. GST");
  eq(cell(h, "Taxable value"), "1,714.29"); eq(cell(h, "Total \\(paid\\)"), "1,800.00");
  ok(h.includes("CGST @ 2.5%</td><td class=\"r\">₹42.86"), "CGST");
});
test("a full-price invoice is unchanged: ₹1,904.76 a zip", () => {
  const h = inv(4000, 2);
  ok(h.includes("₹1,904.76") && h.includes("₹3,809.52"), "rate and line total");
});
