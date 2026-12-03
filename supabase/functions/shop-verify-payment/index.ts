// Shop: confirm a Razorpay payment really came from Razorpay (signature check), then mark the order paid.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function hmac(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = await req.json();
    const expected = await hmac(Deno.env.get("RAZORPAY_KEY_SECRET")!, `${razorpay_order_id}|${razorpay_payment_id}`);
    if (!razorpay_signature || expected !== razorpay_signature) return json({ ok: false, error: "Payment could not be verified." }, 400);
    const url = `${Deno.env.get("SUPABASE_URL")}/rest/v1/shop_orders?razorpay_order_id=eq.${encodeURIComponent(razorpay_order_id)}`;
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const r = await fetch(url, {
      method: "PATCH",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ status: "paid", razorpay_payment_id, paid_at: new Date().toISOString() }),
    });
    const rows = await r.json();
    return json({ ok: true, ref: rows?.[0]?.ref || null });
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: "Payment could not be verified." }, 400);
  }
});
