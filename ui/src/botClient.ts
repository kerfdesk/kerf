// The TypeScript client of Connect a bot, as examples/bots/ts/kerf_bot.ts has it.
// Written by scripts/bot-client.mjs: change the example, then run `node scripts/bot-client.mjs`.

/** What the download of the dialog saves as kerf_bot.ts. */
export const KERF_BOT_TS = String.raw`// kerf_bot.ts - one file, no dependencies: a client for the bot door of KERF (Node 22+, Bun, Deno, a browser).
//
//   KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> node kerf_bot.ts      places an order in PAPER, moves it, cancels it
//
// The door speaks Hyperliquid's own /info, /exchange and /ws. KERF signs with its agent key after the token's limits, the
// request budget and the desk's gates, so nothing here signs. What the client adds is the three things a bot gets wrong:
//  - a 429 waits for retry_after_ms and asks again (the desk keeps the address's budget; the exchange never sees the excess);
//  - an /exchange call that gets no answer is NEVER sent again: ask orderStatus(cloid) (an unknown answer is "unknown", not "not placed");
//  - the socket reconnects, subscribes again and says so, so a bot that was away knows it.

export type Json = Record<string, any>;
export type Tif = "Gtc" | "Alo" | "Ioc";
export interface Limit { coin: string; isBuy: boolean; px: string; sz: string; tif?: Tif; reduceOnly?: boolean; cloid?: string }

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class KerfBot {
  private assets = new Map<string, number>();
  readonly base: string;
  // no parameter property: Node runs this file as it is, by stripping the types
  constructor(base: string = process.env.KERF_BASE_URL ?? "") {
    this.base = base;
    if (!base) throw new Error("set KERF_BASE_URL to http://127.0.0.1:<port>/hl/<token> (Connect a bot in the desk)");
  }

  private async post(path: string, body: unknown, retries = 5): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(this.base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const text = await res.text();
      const json = text ? JSON.parse(text) : {};
      if (res.status === 429 && attempt < retries) {
        await wait(Math.min(Number(json.retry_after_ms ?? 1000), 10_000));
        continue;
      }
      if (!res.ok) throw new Error(res.status + " " + (json.msg ?? text));
      return json;
    }
  }

  info(body: Json): Promise<any> { return this.post("/info", body); }
  /** An /exchange action. A failure to hear back is thrown as it is: look the order up by cloid, do not send it again. */
  exchange(action: Json): Promise<any> { return this.post("/exchange", { action, nonce: Date.now(), signature: {} }, 0); }

  async asset(coin: string): Promise<number> {
    if (!this.assets.size) ((await this.info({ type: "meta" })).universe as Json[]).forEach((a, i) => this.assets.set(a.name, i));
    const id = this.assets.get(coin);
    if (id === undefined) throw new Error("unknown market " + coin);
    return id;
  }

  private async wire(o: Limit): Promise<Json> {
    const w: Json = { a: await this.asset(o.coin), b: o.isBuy, p: o.px, s: o.sz, r: o.reduceOnly ?? false, t: { limit: { tif: o.tif ?? "Gtc" } } };
    if (o.cloid) w.c = o.cloid;
    return w;
  }

  /** The first status of an order: {resting:{oid}}, {filled:{...}} or {error}. */
  async order(o: Limit): Promise<Json> {
    const r = await this.exchange({ type: "order", grouping: "na", orders: [await this.wire(o)] });
    if (r.status !== "ok") throw new Error(String(r.response));
    return r.response.data.statuses[0];
  }
  async modify(oid: number | string, o: Limit): Promise<Json> {
    const r = await this.exchange({ type: "modify", oid, order: await this.wire(o) });
    if (r.status !== "ok") throw new Error(String(r.response));
    return r.response.data.statuses[0];
  }
  async cancel(coin: string, oid: number): Promise<Json> {
    return (await this.exchange({ type: "cancel", cancels: [{ a: await this.asset(coin), o: oid }] })).response?.data?.statuses?.[0];
  }
  async cancelByCloid(coin: string, cloid: string): Promise<Json> {
    return (await this.exchange({ type: "cancelByCloid", cancels: [{ asset: await this.asset(coin), cloid }] })).response?.data?.statuses?.[0];
  }
  orderStatus(cloid: string): Promise<Json> { return this.info({ type: "orderStatus", user: "0x0", oid: cloid }); }

  /** Subscribe ({type:"l2Book",coin:"BTC"}, {type:"orderUpdates",user:"0x0"} ...); returns the way out. Reconnects by itself. */
  subscribe(subscription: Json, onMessage: (msg: Json) => void, onEvent: (what: string) => void = () => {}): () => void {
    let ws: WebSocket | undefined, closed = false, backoff = 500, ping: ReturnType<typeof setInterval> | undefined;
    const connect = () => {
      ws = new WebSocket(this.base.replace(/^http/, "ws") + "/ws");
      ws.onopen = () => { backoff = 500; ws!.send(JSON.stringify({ method: "subscribe", subscription })); ping = setInterval(() => ws?.send('{"method":"ping"}'), 30_000); onEvent("connected"); };
      ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.channel === subscription.type || (subscription.type === "userEvents" && m.channel === "user")) onMessage(m); else if (m.channel === "error") onEvent(String(m.data)); };
      ws.onclose = () => { clearInterval(ping); if (!closed) { onEvent("reconnecting"); setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 10_000); } };
    };
    connect();
    return () => { closed = true; clearInterval(ping); ws?.close(); };
  }
}

// ---- a PAPER demo: node kerf_bot.ts ----
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop()!)) {
  const bot = new KerfBot();
  const mid = Number((await bot.info({ type: "allMids" })).BTC);
  const cloid = "0x" + Date.now().toString(16).padStart(32, "0");
  const px = (f: number) => String(Math.round(mid * f));
  const placed = await bot.order({ coin: "BTC", isBuy: true, px: px(0.99), sz: "0.001", cloid });
  console.log("placed", placed);
  const moved = await bot.modify(placed.resting.oid, { coin: "BTC", isBuy: true, px: px(0.985), sz: "0.001", cloid });
  console.log("moved ", moved);
  console.log("status", (await bot.orderStatus(cloid)).status);
  console.log("cancel", await bot.cancelByCloid("BTC", cloid));
}
`;
