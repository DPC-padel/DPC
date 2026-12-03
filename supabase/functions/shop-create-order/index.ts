// Shop: create a Razorpay order for the bag. Prices are set HERE, never trusted from the browser.
// Secrets (Supabase → Edge Functions → Secrets): RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
const PRICES: Record<string, { name: string; price: number }> = {
  "league-hoodie": { name: "The League Hoodie", price: 2999 },
};
const SIZES = ["S", "M", "L", "XL", "XXL"];
const SHIPPING = { courier: 99, freeOver: 2999 };
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const { items, customer, ship, address } = await req.json();
    if (!Array.isArray(items) || !items.length || items.length > 20) return json({ error: "Your bag is empty." }, 400);
    const lines = items.map((i: { id: string; size: string; qty: number }) => {
      const p = PRICES[i.id];
      const qty = Math.floor(Number(i.qty));
      if (!p || !SIZES.includes(i.size) || !(qty >= 1 && qty <= 10)) throw new Error("bad item");
      return { id: i.id, name: p.name, size: i.size, qty, price: p.price, total: p.price * qty };
    });
    const name = String(customer?.name || "").trim().slice(0, 80);
    const phone = String(customer?.phone || "").replace(/\D/g, "").slice(-10);
    const email = String(customer?.email || "").trim().slice(0, 120);
    if (!name || !/^[6-9]\d{9}$/.test(phone) || !/^\S+@\S+\.\S+$/.test(email)) return json({ error: "Check your name, mobile and email." }, 400);
    const courier = ship === "courier";
    if (courier && !String(address || "").trim()) return json({ error: "Add a delivery address." }, 400);
    const subtotal = lines.reduce((a: number, l: { total: number }) => a + l.total, 0);
    const shipping = courier && subtotal < SHIPPING.freeOver ? SHIPPING.courier : 0;
    const total = subtotal + shipping;
    const ref = "DPC-" + crypto.randomUUID().slice(0, 6).toUpperCase();

    const keyId = Deno.env.get("RAZORPAY_KEY_ID")!, secret = Deno.env.get("RAZORPAY_KEY_SECRET")!;
    const rz = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${keyId}:${secret}`) },
      body: JSON.stringify({ amount: total * 100, currency: "INR", receipt: ref, notes: { ref, name, phone } }),
    });
    const order = await rz.json();
    if (!rz.ok) { console.error(order); return json({ error: "Couldn't start the payment. Try again." }, 502); }

    const db = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/shop_orders`, {
      method: "POST",
      headers: { apikey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ ref, razorpay_order_id: order.id, status: "created", name, phone, email, ship: courier ? "courier" : "pickup", address: courier ? String(address).trim().slice(0, 300) : "", items: lines, subtotal, shipping, total }),
    });
    if (!db.ok) console.error("order not saved", await db.text());
    return json({ key: keyId, order_id: order.id, amount: order.amount, currency: "INR", ref });
  } catch (e) {
    console.error(e);
    return json({ error: "Something in your bag isn't right. Refresh and try again." }, 400);
  }
});
