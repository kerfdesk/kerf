// The two-sided quoter of py/sdk_quoter.py on the TypeScript SDK (@nktkas/hyperliquid), with the book from a
// socket: when the socket is dropped the SDK connects again and subscribes again by itself. A 429 waits, a
// lost answer is asked about by cloid before anything is sent again.
//
//   npm i @nktkas/hyperliquid viem
//   KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> KERF_COIN=BTC node sdk_quoter.mjs [minutes]
import { ExchangeClient, HttpTransport, InfoClient, SubscriptionClient, WebSocketTransport } from "@nktkas/hyperliquid";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";

const URL_ = process.env.KERF_BASE_URL; // <- the one line that is KERF's
const COIN = process.env.KERF_COIN ?? "BTC";
const MINUTES = Number(process.argv[2] ?? 60);
const wallet = privateKeyToAccount(generatePrivateKey()); // any key: KERF signs with its own
const http = new HttpTransport({ apiUrl: URL_ });
const info = new InfoClient({ transport: http });
const ex = new ExchangeClient({ transport: http, wallet });
const live = new SubscriptionClient({ transport: new WebSocketTransport({ url: `ws${URL_.slice(4)}/ws` }) });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
let pause = 1000;

/** One request; a 429 waits (1 s, then twice as long, at most 30 s) and asks again. */
async function call(what) {
  for (;;) {
    try {
      const answer = await what();
      pause = 1000;
      return answer;
    } catch (e) {
      if (e?.response?.status !== 429) throw e;
      console.log(`429: waiting ${pause / 1000} s`);
      await wait(pause);
      pause = Math.min(pause * 2, 30_000);
    }
  }
}

const lost = (e) => e?.response?.status >= 500 || /fetch failed|ECONN|timeout|aborted/i.test(String(e?.message));

async function place(asset, isBuy, px, sz) {
  const cloid = `0x${randomBytes(16).toString("hex")}`;
  for (let i = 0; i < 3; i += 1) {
    try {
      return [await call(() => ex.order({ orders: [{ a: asset, b: isBuy, p: px, s: sz, r: false, t: { limit: { tif: "Alo" } }, c: cloid }], grouping: "na" })), cloid];
    } catch (e) {
      if (!lost(e)) throw e;
      // the answer is lost: the order may stand all the same
      console.log("no answer: asking by cloid before anything is sent again");
      const status = await call(() => info.orderStatus({ user: wallet.address, oid: cloid }));
      if (status.status !== "unknownOid") return [status, cloid];
    }
  }
  return [null, cloid];
}

const meta = await call(() => info.meta());
const asset = meta.universe.findIndex((m) => m.name === COIN);
const decimals = meta.universe[asset].szDecimals;
const price = (px) => Number(Number(px.toPrecision(5)).toFixed(6 - decimals));
let book = null;
// a REPLAY tape may start later: wait for the market
for (;;) {
  const first = await call(() => info.l2Book({ coin: COIN })).catch((e) => { console.log(`no book yet: ${String(e?.message).slice(0, 100)}`); return null; });
  if (first?.levels?.[0]?.length) break;
  await wait(10_000);
}
await live.l2Book({ coin: COIN }, (b) => { book = b; });
const end = Date.now() + MINUTES * 60_000;
let mine = [];
while (Date.now() < end) {
  try {
    if (mine.length) await call(() => ex.cancelByCloid({ cancels: mine.map((cloid) => ({ asset, cloid })) })).catch(() => {});
    mine = [];
    const levels = book?.levels ?? (await call(() => info.l2Book({ coin: COIN }))).levels;
    const mid = (Number(levels[0][0].px) + Number(levels[1][0].px)) / 2;
    const state = await call(() => info.clearinghouseState({ user: wallet.address }));
    const held = state.assetPositions.filter((p) => p.position.coin === COIN).reduce((s, p) => s + Number(p.position.szi), 0);
    const sz = (12.5 / mid).toFixed(decimals);
    for (const isBuy of [true, false]) {
      if (Math.abs(held * mid) >= 100 && isBuy === held > 0) continue;
      const px = price(mid * (isBuy ? 0.997 : 1.003));
      const [answer, cloid] = await place(asset, isBuy, String(px), sz);
      mine.push(cloid);
      console.log(answer ? "placed" : "not placed", isBuy ? "buy" : "sell", px);
    }
  } catch (e) {
    console.log(`skipped a round: ${String(e?.message).slice(0, 120)}`);
  }
  await wait(20_000);
}
if (mine.length) await call(() => ex.cancelByCloid({ cancels: mine.map((cloid) => ({ asset, cloid })) })).catch(() => {});
// a bot leaves its world with nothing behind: no order, no position
const end_ = await call(() => info.clearinghouseState({ user: wallet.address }));
const left = end_.assetPositions.filter((p) => p.position.coin === COIN).reduce((s, p) => s + Number(p.position.szi), 0);
if (left !== 0) {
  const levels = (await call(() => info.l2Book({ coin: COIN }))).levels;
  const px = price(Number(left > 0 ? levels[0][0].px : levels[1][0].px) * (left > 0 ? 0.99 : 1.01));
  const closed = await call(() => ex.order({ orders: [{ a: asset, b: left < 0, p: String(px), s: Math.abs(left).toFixed(decimals), r: true, t: { limit: { tif: "Ioc" } } }], grouping: "na" }));
  console.log("close:", JSON.stringify(closed.response?.data?.statuses?.[0]));
}
console.log("done");
process.exit(0);
