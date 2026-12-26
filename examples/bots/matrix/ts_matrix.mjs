// @nktkas/hyperliquid (TypeScript SDK) against KERF's PAPER desk: only the two addresses changed. Version 0.25 or newer: an
// older one drops the token from the address.
import { ExchangeClient, HttpTransport, InfoClient, SubscriptionClient, WebSocketTransport } from "@nktkas/hyperliquid";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const URL_ = process.env.KERF_BASE_URL;
const COIN = "ETH";
let passed = 0;
let failed = 0;
async function run(name, call, right = () => true) {
  let answer;
  let said = "";
  let ok = false;
  try {
    answer = await call();
    ok = Boolean(right(answer));
    if (!ok) said = `: ${JSON.stringify(answer)?.slice(0, 300)}`;
  } catch (e) {
    said = `: ${e?.name}: ${String(e?.message).slice(0, 300)}`;
  }
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ts-sdk ${name}${said}`);
  return answer;
}
const fails = (call) => async () => { try { return { status: "ok", answer: await call() }; } catch (e) { return { status: "err", text: String(e?.message) }; } };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const wallet = privateKeyToAccount(generatePrivateKey());
const user = wallet.address;
const http = new HttpTransport({ apiUrl: URL_ });
const info = new InfoClient({ transport: http });
const ex = new ExchangeClient({ transport: http, wallet });
const socket = new WebSocketTransport({ url: `ws${URL_.slice(4)}/ws` });
const live = new SubscriptionClient({ transport: socket });
const heard = { l2Book: [], userFills: [], orderUpdates: [] };
await run("subscribe", async () => {
  await live.l2Book({ coin: COIN }, (e) => heard.l2Book.push(e));
  await live.userFills({ user }, (e) => heard.userFills.push(e));
  await live.orderUpdates({ user }, (e) => heard.orderUpdates.push(...e));
});

const meta = await run("meta", () => info.meta(), (m) => m.universe.length > 50);
const asset = meta.universe.findIndex((m) => m.name === COIN);
const decimals = meta.universe[asset].szDecimals;
const mid = Number((await run("allMids", () => info.allMids(), (m) => Number(m[COIN]) > 0))[COIN]);
const size = (50 / mid).toFixed(decimals);
const px = (k) => String(Number((mid * k).toFixed(1)));
const order = (o) => ({ orders: [{ a: asset, r: false, s: size, ...o }], grouping: "na" });
const first = (a) => a.response.data.statuses[0];

await run("clearinghouseState", () => info.clearinghouseState({ user }), (s) => Number(s.marginSummary.accountValue) > 0);
await run("spotClearinghouseState", () => info.spotClearinghouseState({ user }), (s) => s.balances[0].coin === "USDC");
await run("userFees", () => info.userFees({ user }), (s) => Number(s.userCrossRate) > 0);
await run("activeAssetData", () => info.activeAssetData({ user, coin: COIN }), (s) => s.leverage.value > 0);
await run("updateLeverage", () => ex.updateLeverage({ asset, isCross: true, leverage: 4 }), (a) => a.status === "ok");
// (the SDK reads a cloid that fits a whole number as an order number: this one does not)
const cloid = `0xb07${Date.now().toString(16).padStart(29, "0")}`;
const placed = await run("order", () => ex.order(order({ b: true, p: px(0.98), t: { limit: { tif: "Alo" } }, c: cloid })), (a) => first(a).resting);
const oid = first(placed).resting.oid;
await run("openOrders", () => info.openOrders({ user }), (list) => list.some((o) => o.oid === oid));
await run("orderStatus", () => info.orderStatus({ user, oid: cloid }), (s) => s.order.status === "open");
await run("modify", () => ex.modify({ oid, order: { a: asset, b: true, p: px(0.979), s: size, r: false, t: { limit: { tif: "Alo" } }, c: cloid } }), (a) => a.status === "ok");
await run("cancelByCloid", () => ex.cancelByCloid({ cancels: [{ asset, cloid }] }), (a) => first(a) === "success");
await run("a canceled order says so", () => info.orderStatus({ user, oid: cloid }), (s) => s.order.status === "canceled");
await run("a group: entry, stop and target", () => ex.order({ grouping: "normalTpsl", orders: [
  { a: asset, b: true, p: px(1.01), s: size, r: false, t: { limit: { tif: "Ioc" } } },
  { a: asset, b: false, p: px(0.9), s: size, r: true, t: { trigger: { isMarket: true, triggerPx: px(0.95), tpsl: "sl" } } },
  { a: asset, b: false, p: px(1.05), s: size, r: true, t: { trigger: { isMarket: true, triggerPx: px(1.05), tpsl: "tp" } } },
] }), (a) => a.response.data.statuses.length === 3 && first(a).filled);
await wait(1500);
const triggers = await run("frontendOpenOrders", () => info.frontendOpenOrders({ user }), (list) => list.filter((o) => o.coin === COIN && o.isTrigger).length === 2);
await run("cancel", () => ex.cancel({ cancels: triggers.filter((o) => o.coin === COIN).map((o) => ({ a: asset, o: o.oid })) }), (a) => a.response.data.statuses.every((s) => s === "success"));
await run("close, reduce-only", () => ex.order(order({ b: false, r: true, p: px(0.95), t: { limit: { tif: "Ioc" } } })), (a) => first(a).filled);
await run("userFills", () => info.userFills({ user }), (list) => list.length >= 2);
await run("userFillsByTime", () => info.userFillsByTime({ user, startTime: Date.now() - 60_000 }), (list) => list.length >= 2);
await run("historicalOrders", () => info.historicalOrders({ user }), (list) => list.length >= 3);
await run("scheduleCancel is not ok", fails(() => ex.scheduleCancel({ time: Date.now() + 60_000 })), (a) => a.status === "err" && a.text.includes("not armed"));
await run("approveBuilderFee is not sent", fails(() => ex.approveBuilderFee({ builder: `0x${"1".repeat(40)}`, maxFeeRate: "0.01%" })), (a) => a.status === "err" && a.text.includes("main wallet"));
for (let k = 0; k < 25 && !heard.l2Book.length; k += 1) await wait(1000); // the plain book: a frame in up to 18 s
for (const kind of Object.keys(heard)) await run(`ws ${kind}`, () => heard[kind], (list) => list.length > 0);
console.log(`MATRIX ts-sdk: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
