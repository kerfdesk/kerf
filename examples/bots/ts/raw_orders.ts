// Raw /info and /exchange against KERF's PAPER desk (Node 22+: node raw_orders.ts).
//   KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> node raw_orders.ts
const BASE = process.env.KERF_BASE_URL!;
const post = async (path: string, body: unknown) =>
  (await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();

const meta: any = await post("/info", { type: "meta" });
const btc = meta.universe.findIndex((a: any) => a.name === "BTC");
const mid = Number(((await post("/info", { type: "allMids" })) as any).BTC);
const cloid = "0x" + Date.now().toString(16).padStart(32, "0");
const action = { type: "order", grouping: "na", orders: [{ a: btc, b: true, p: String(Math.round(mid * 0.99)), s: "0.001", r: false, t: { limit: { tif: "Gtc" } }, c: cloid }] };
console.log(await post("/exchange", { action, nonce: Date.now() }));
console.log(await post("/exchange", { action: { type: "cancelByCloid", cancels: [{ asset: btc, cloid }] }, nonce: Date.now() }));
