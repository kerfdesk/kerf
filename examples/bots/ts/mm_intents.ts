// A Smart Maker intent from TypeScript (Node 22+): state what you want, read what happened.
//   KERF_TRADE_TOKEN=<token of the API> node mm_intents.ts
import { request } from "node:http";

const URL = process.env.KERF_URL ?? "http://127.0.0.1:8787/api/ext/v1";
// node:http, not fetch: /api/ext/v1 refuses any Sec-Fetch-* header, and Node's fetch sends one
const call = (method: string, path: string, body?: unknown): Promise<any> =>
  new Promise((resolve, reject) => {
    const text = body ? JSON.stringify(body) : "";
    const req = request(URL + path, { method, headers: { Authorization: `Bearer ${process.env.KERF_TRADE_TOKEN}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } }, (res) => {
      let heard = "";
      res.on("data", (piece) => (heard += piece));
      res.on("end", () => resolve(JSON.parse(heard || "{}")));
    });
    req.on("error", reject);
    req.end(text);
  });

const mine = `ts-${Date.now()}`;
console.log(await call("POST", "/intents", { intent: "smart_maker", client_id: mine, coin: "BTC", side: "buy", size_usd: 50, anti_snipe: true, max_slippage_bps: 25 }));
for (let i = 0; i < 10; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const now: any = (await call("GET", "/intents/" + mine)).data ?? {};
  console.log(now.state, now.filled_usd, now.avg_px);
  if (["done", "canceled", "failed"].includes(now.state)) break;
}
console.log(await call("DELETE", "/intents/" + mine));
