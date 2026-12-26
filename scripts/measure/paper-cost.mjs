// What execution costs on a running PAPER desk, measured from outside: a taker order, a Smart Maker
// order and a Passive TWAP on each market, in the same time slots, against the mid at the moment the
// order was sent. It places PAPER orders only: it refuses to start unless the desk says it is paper.
//
//   node scripts/measure/paper-cost.mjs --url http://127.0.0.1:8961 --secret <kerf-ui-8961.secret>
//        --out <dir> [--coins BTC,ETH,HYPE,xyz:SP500] [--slots 20] [--slot-s 300] [--usd 1000]
//        [--maker-cap-s 120] [--twap-min 5] [--urgency passive|normal|urgent] [--chase-hl on]
//
// --chase-hl on: a fourth way in every slot, "Chase HL": what the exchange's own Chase order does, driven
// from here through the desk's bot door (1.3). A post-only order one tick inside the best price of its
// side (at the best price when the spread is one tick), moved with a native modify each time the best
// price changes (at most once in CHASE_MOVE_MS), until it fills or the Smart Maker's cap runs out. A
// bot's raw order carries no builder code: its fills pay the exchange fee alone.
//
// --urgency: the urgency the Smart Maker orders are started with (1.3; left out, the request
// carries none, as a 1.2 desk expects).
//
// Node 22 or newer, no dependencies. The desk's journal supplies the fills and their +5 s / +30 s
// markouts; the mid at send comes from the script's own subscription to the public book-top stream,
// so both ends of a measurement do not come from the code that is being measured.
//
// Output in <dir>: orders.jsonl (one line per order), journal.csv (the desk's own export), bbo.jsonl
// (the recorded book tops), summary.json and summary.md.

import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { claimFills, fillsOf } from "./fills.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((out, word, i, all) => (word.startsWith("--") ? [...out, [word.slice(2), all[i + 1]]] : out), []),
);
const URL_DESK = args.url ?? "http://127.0.0.1:8961";
const COINS = (args.coins ?? "BTC,ETH,HYPE,xyz:SP500").split(",");
const SLOTS = Number(args.slots ?? 20);
const SLOT_MS = Number(args["slot-s"] ?? 300) * 1000;
const USD = Number(args.usd ?? 1000);
const MAKER_CAP_MS = Number(args["maker-cap-s"] ?? 120) * 1000;
const TWAP_MIN = Number(args["twap-min"] ?? 5);
const URGENCY = args.urgency ?? null;
const CHASE_HL = args["chase-hl"] === "on";
const CHASE_MOVE_MS = 200;
const OUT = args.out;
if (!OUT || !args.secret) throw new Error("--out and --secret are required");
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...words) => console.log(new Date().toISOString().slice(11, 19), ...words);

// ---- the desk ---------------------------------------------------------------------------------
const secret = readFileSync(args.secret, "utf8").trim();
let cookie = "";

async function signIn() {
  const answer = await fetch(`${URL_DESK}/?k=${secret}`, { redirect: "manual" });
  cookie = (answer.headers.get("set-cookie") ?? "").split(";")[0];
  if (!cookie) throw new Error(`the desk did not sign the script in (HTTP ${answer.status})`);
}

async function desk(route, body) {
  const answer = await fetch(`${URL_DESK}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Cookie: cookie, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await answer.text();
  if (route.startsWith("/api/journal.csv")) return text;
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${route}: HTTP ${answer.status}: ${text.slice(0, 200)}`);
  }
  if (!answer.ok || json.ok === false) throw new Error(`${route}: ${json.error?.message ?? json.error ?? answer.status}`);
  return json.data ?? json.result ?? json;
}

// ---- the public book tops ---------------------------------------------------------------------
/** coin -> [[local ms, mid, bid, ask]], in the order heard */
const tops = new Map(COINS.map((coin) => [coin, []]));
const bboFile = createWriteStream(path.join(OUT, "bbo.jsonl"), { flags: "a" });
let stopping = false;

function listen() {
  const socket = new WebSocket("wss://api.hyperliquid.xyz/ws");
  let ping;
  socket.onopen = () => {
    for (const coin of COINS) socket.send(JSON.stringify({ method: "subscribe", subscription: { type: "bbo", coin } }));
    ping = setInterval(() => socket.send(JSON.stringify({ method: "ping" })), 30_000);
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.channel !== "bbo") return;
    const { coin, bbo } = message.data;
    if (!bbo?.[0] || !bbo?.[1]) return;
    const bid = Number(bbo[0].px);
    const ask = Number(bbo[1].px);
    const at = Date.now();
    tops.get(coin)?.push([at, (bid + ask) / 2, bid, ask]);
    bboFile.write(`${JSON.stringify([at, coin, bid, ask])}\n`);
  };
  socket.onclose = () => {
    clearInterval(ping);
    if (!stopping) setTimeout(listen, 1_000);
  };
  socket.onerror = () => {};
}

/** The last book top heard at or before `at`, or null when the feed had gone quiet for more than 5 s. */
function topAt(coin, at) {
  const series = tops.get(coin);
  let low = 0;
  let high = series.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (series[middle][0] <= at) low = middle + 1;
    else high = middle;
  }
  const found = series[low - 1];
  return found && at - found[0] <= 5_000 ? { at: found[0], mid: found[1], bid: found[2], ask: found[3] } : null;
}

// ---- the journal ------------------------------------------------------------------------------
function parseCsv(text) {
  const rows = text.trim().split(/\r?\n/);
  const names = rows.shift().split(",");
  return rows.map((row) => {
    const cells = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < row.length; i += 1) {
      const c = row[i];
      if (quoted) {
        if (c === '"' && row[i + 1] === '"') (cell += '"'), (i += 1);
        else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") (cells.push(cell), (cell = ""));
      else cell += c;
    }
    cells.push(cell);
    return Object.fromEntries(names.map((name, i) => [name, cells[i]]));
  });
}

async function journal() {
  const text = await desk("/api/journal.csv?range=all");
  return { text, rows: parseCsv(text) };
}

const num = (value) => (value === undefined || value === "" ? null : Number(value));

async function filledSize(order) {
  const { rows } = await journal();
  return fillsOf(rows, order).reduce((sum, row) => sum + Number(row.size), 0);
}

// ---- one order of each kind -------------------------------------------------------------------
const orders = [];
const ordersFile = createWriteStream(path.join(OUT, "orders.jsonl"), { flags: "a" });

function begin(method, coin, slot, isBuy) {
  const sent = Date.now();
  const top = topAt(coin, sent);
  const order = { method, coin, slot, side: isBuy ? "buy" : "sell", sent, mid: top?.mid ?? null, spread_bps: top ? ((top.ask - top.bid) / top.mid) * 1e4 : null, owner: null, size: null, error: null, ended: null, cancel_mid: null };
  orders.push(order);
  return order;
}

function settle(order) {
  order.ended ??= Date.now();
  ordersFile.write(`${JSON.stringify(order)}\n`);
}

async function taker(coin, slot, isBuy) {
  const order = begin("taker", coin, slot, isBuy);
  try {
    const answer = await desk("/api/order/market", { coin, is_buy: isBuy, usd: USD });
    order.size = Number(answer.size);
  } catch (error) {
    order.error = String(error.message);
  }
  await sleep(3_000);
  settle(order);
}

async function smartMaker(coin, slot, isBuy) {
  const order = begin("smart_maker", coin, slot, isBuy);
  try {
    // what the order ticket sends with its defaults
    const { id } = await desk("/api/chase/start", { coin, is_buy: isBuy, usd: USD, size: null, offset_ticks: 0, max_chase_bps: 50, slice_usd: null, reduce_only: false, shield_enabled: true, exchange_stop: null, stealth: false, split: false, zero_overfill: false, ...(URGENCY ? { urgency: URGENCY } : {}) });
    order.owner = `engine#${id}`; // the journal names a task by the id its start answered
    order.size = order.mid ? USD / order.mid : null;
    const deadline = order.sent + MAKER_CAP_MS;
    let filled = 0;
    while (Date.now() < deadline) {
      await sleep(2_000);
      filled = await filledSize(order);
      if (order.size && filled >= order.size * 0.985) break;
    }
    if (!order.size || filled < order.size * 0.985) {
      order.cancel_mid = topAt(coin, Date.now())?.mid ?? null;
      await desk("/api/chase/cancel", { id }).catch((error) => (order.cancel_error = String(error.message)));
      order.capped = true;
    }
  } catch (error) {
    order.error = String(error.message);
  }
  settle(order);
}

// ---- Chase HL, through the bot door ------------------------------------------------------------
let door = null; // http://127.0.0.1:<port>/hl/<token>
/** coin -> { asset, szDecimals } */
const listed = new Map();

/** A POST to the door over node:http: the built-in fetch adds a sec-fetch-mode header, and the door takes that for a web page. */
function post(url, body) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const request = http.request(url, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } }, (answer) => {
      let heard = "";
      answer.setEncoding("utf8");
      answer.on("data", (piece) => (heard += piece));
      answer.on("end", () => resolve({ status: answer.statusCode, text: heard }));
    });
    request.on("error", reject);
    request.end(text);
  });
}

async function bot(route, body) {
  for (let attempt = 0; ; attempt += 1) {
    const { status, text } = await post(door + route, body);
    const json = text ? JSON.parse(text) : {};
    if (status === 429 && attempt < 5) {
      await sleep(Math.min(Number(json.retry_after_ms ?? 1000), 5_000));
      continue;
    }
    if (status !== 200) throw new Error(`door ${route}: ${status} ${json.msg ?? text.slice(0, 160)}`);
    return json;
  }
}
const act = (action) => bot("/exchange", { action, nonce: Date.now(), signature: {} });

async function openDoor() {
  const made = await desk("/api/bots", { name: `chase-hl-${Date.now() % 100000}`, mode: "paper" });
  door = made.base_url ?? made.bot?.base_url;
  if (!door) throw new Error("the desk made no bot: is it 1.3 with the bot door?");
  const dexes = await bot("/info", { type: "perpDexs" });
  for (const coin of COINS) {
    const dex = coin.includes(":") ? coin.split(":")[0] : "";
    const at = dex ? dexes.findIndex((d) => d?.name === dex) : 0;
    if (at < 0) throw new Error(`no perp dex "${dex}"`);
    const meta = await bot("/info", dex ? { type: "meta", dex } : { type: "meta" });
    const index = meta.universe.findIndex((a) => a.name === coin);
    if (index < 0) throw new Error(`${coin} is not listed`);
    listed.set(coin, { asset: at === 0 ? index : 100000 + at * 10000 + index, szDecimals: meta.universe[index].szDecimals });
  }
}

/** The price step at this price: five significant figures, whole prices always, 6 - szDecimals decimals at most. */
function stepAt(price, szDecimals) {
  const figures = 10 ** (Math.floor(Math.log10(price)) - 4);
  return Math.max(Math.min(figures, 1), 10 ** -(6 - szDecimals));
}

/** Where a Chase order stands on this book top: one step inside the best price of its side, never across. */
function chasePrice(top, isBuy, szDecimals) {
  const step = stepAt(top.mid, szDecimals);
  const room = Math.round((top.ask - top.bid) / step) >= 2;
  const price = isBuy ? top.bid + (room ? step : 0) : top.ask - (room ? step : 0);
  return price.toFixed(Math.max(0, -Math.round(Math.log10(step))));
}

async function chaseHl(coin, slot, isBuy) {
  const order = begin("chase_hl", coin, slot, isBuy);
  order.moves = 0;
  try {
    const { asset, szDecimals } = listed.get(coin);
    if (!order.mid) throw new Error("no book top at send");
    order.size = Number((USD / order.mid).toFixed(szDecimals));
    const cloid = `0x${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const wire = (price, size) => ({ a: asset, b: isBuy, p: price, s: size.toFixed(szDecimals), r: false, t: { limit: { tif: "Alo" } }, c: cloid });
    const deadline = order.sent + MAKER_CAP_MS;
    let price = null; // where the order rests; null: not resting
    let left = order.size;
    let moved = 0;
    let asked = 0;
    let done = false;
    while (Date.now() < deadline && !done) {
      const top = topAt(coin, Date.now());
      const want = top ? chasePrice(top, isBuy, szDecimals) : null;
      if (want && price === null) {
        // a post-only order that would cross is refused: the next turn asks again on a fresh top
        const status = (await act({ type: "order", grouping: "na", orders: [wire(want, left)] })).response?.data?.statuses?.[0];
        if (status?.resting) (price = want), (moved = Date.now());
        else if (status?.filled) done = true;
        else order.refused = (order.refused ?? 0) + 1;
      } else if (want && want !== price && Date.now() - moved >= CHASE_MOVE_MS) {
        // a modify rests its whole size anew: what filled since the last look must not be ordered twice
        const now = await bot("/info", { type: "orderStatus", user: "0x0000000000000000000000000000000000000000", oid: cloid });
        if (now.status !== "order" || now.order?.status !== "open") {
          done = true;
          break;
        }
        left = Number(now.order.order.sz) || left;
        const answer = await act({ type: "modify", oid: cloid, order: wire(want, left) });
        const status = answer.response?.data?.statuses?.[0];
        moved = Date.now();
        if (answer.status === "ok" && !status?.error) (price = want), (order.moves += 1);
        else asked = 0; // filled meanwhile, or refused as crossing: the status below says which
      }
      if (price !== null && Date.now() - asked >= 1_000) {
        asked = Date.now();
        const status = await bot("/info", { type: "orderStatus", user: "0x0000000000000000000000000000000000000000", oid: cloid });
        if (status.status !== "order" || status.order?.status !== "open") done = true;
        else left = Number(status.order.order.sz) || left;
      }
      await sleep(50);
    }
    if (!done) {
      order.cancel_mid = topAt(coin, Date.now())?.mid ?? null;
      await act({ type: "cancelByCloid", cancels: [{ asset, cloid }] }).catch((error) => (order.cancel_error = String(error.message)));
      order.capped = true;
    }
  } catch (error) {
    order.error = String(error.message);
  }
  order.ended = Date.now();
  await sleep(1_000);
  ordersFile.write(`${JSON.stringify(order)}\n`);
}

async function passiveTwap(coin, slot, isBuy) {
  const order = begin("passive_twap", coin, slot, isBuy);
  try {
    const { id } = await desk("/api/twap/start", { coin, is_buy: isBuy, usd: USD, duration_min: TWAP_MIN, slice_interval_s: null, randomize: true, price_guard: null, mode: "strict_passive", max_spread_bps: null, split: false, offset_ticks: 0, shield_enabled: true, exchange_stop: null });
    order.owner = `engine#${id}`;
    order.size = order.mid ? USD / order.mid : null;
    // the window plus a margin, then whatever still works is canceled
    const deadline = order.sent + TWAP_MIN * 60_000 + 20_000;
    let filled = 0;
    while (Date.now() < deadline) {
      await sleep(5_000);
      filled = await filledSize(order);
      if (order.size && filled >= order.size * 0.985) break;
    }
    if (!order.size || filled < order.size * 0.985) {
      order.cancel_mid = topAt(coin, Date.now())?.mid ?? null;
      await desk("/api/twap/cancel", { id }).catch((error) => (order.cancel_error = String(error.message)));
      order.capped = true;
    }
  } catch (error) {
    order.error = String(error.message);
  }
  settle(order);
}

// ---- the figures ------------------------------------------------------------------------------
/** Sums over orders in USD; a ratio is that sum over the USD it was measured on. */
function summarize(rows) {
  const out = [];
  const own = claimFills(rows, orders);
  for (const method of ["taker", "smart_maker", "chase_hl", "passive_twap"]) {
    for (const coin of [...COINS, "all"]) {
      const chosen = orders.filter((o) => o.method === method && (coin === "all" || o.coin === coin));
      if (!chosen.length) continue;
      const sum = { orders: chosen.length, errors: chosen.filter((o) => o.error).length, asked: 0, filled: 0, maker: 0, fee: 0, builder: 0, slip: 0, unfilled: 0, m5: 0, m5_on: 0, m30: 0, m30_on: 0, slip_on: 0 };
      const times = [];
      const spreads = [];
      for (const order of chosen) {
        if (order.error) continue;
        const fills = own.get(order);
        const sign = order.side === "buy" ? 1 : -1;
        const size = order.size ?? (order.mid ? USD / order.mid : 0);
        const got = fills.reduce((s, f) => s + Number(f.size), 0);
        sum.asked += order.mid ? size * order.mid : USD;
        if (order.spread_bps !== null) spreads.push(order.spread_bps);
        for (const fill of fills) {
          const notional = Number(fill.notional_usd);
          sum.filled += notional;
          if (fill.liquidity.toLowerCase() === "maker") sum.maker += notional;
          sum.fee += num(fill.fee_usd) ?? 0;
          sum.builder += num(fill.builder_fee_usd) ?? 0;
          if (order.mid) {
            sum.slip += (Number(fill.price) - order.mid) * sign * Number(fill.size);
            sum.slip_on += notional;
          }
          if (num(fill.markout_5s_usd) !== null) (sum.m5 += num(fill.markout_5s_usd)), (sum.m5_on += notional);
          if (num(fill.markout_30s_usd) !== null) (sum.m30 += num(fill.markout_30s_usd)), (sum.m30_on += notional);
        }
        if (order.mid && order.cancel_mid && size > got) sum.unfilled += (order.cancel_mid - order.mid) * sign * (size - got);
        if (fills.length) times.push((Math.max(...fills.map((f) => Date.parse(f.time_utc))) - order.sent) / 1000);
      }
      times.sort((a, b) => a - b);
      spreads.sort((a, b) => a - b);
      const bps = (usd, on) => (on > 0 ? (usd / on) * 1e4 : null);
      const fee = bps(sum.fee, sum.filled);
      const slip = bps(sum.slip, sum.slip_on);
      const m5 = bps(sum.m5, sum.m5_on);
      const m30 = bps(sum.m30, sum.m30_on);
      out.push({
        method,
        coin,
        orders: sum.orders,
        errors: sum.errors,
        fill_rate: sum.asked > 0 ? sum.filled / sum.asked : null,
        maker_share: sum.filled > 0 ? sum.maker / sum.filled : null,
        filled_usd: sum.filled,
        fee_bps: fee,
        builder_bps: bps(sum.builder, sum.filled),
        slippage_bps: slip,
        markout5_bps: m5,
        markout30_bps: m30,
        unfilled_cost_bps: bps(sum.unfilled, sum.asked),
        cost_at_send_bps: fee !== null && slip !== null ? fee + slip : null,
        cost_after_30s_bps: fee !== null && m30 !== null ? fee - m30 : null,
        median_seconds: times.length ? times[Math.floor(times.length / 2)] : null,
        median_spread_bps: spreads.length ? spreads[Math.floor(spreads.length / 2)] : null,
      });
    }
  }
  return out;
}

const cell = (value, digits = 2) => (value === null || value === undefined ? "-" : Number(value).toFixed(digits));

function table(figures) {
  const head = "| method | market | orders | filled | maker | fee bps | slip bps | markout 5s | markout 30s | unfilled bps | cost at send bps | cost after 30s bps | $ per $1M after 30s | median s | spread bps |\n|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|";
  return [head, ...figures.map((f) => `| ${f.method} | ${f.coin} | ${f.orders}${f.errors ? ` (${f.errors} err)` : ""} | ${cell(f.fill_rate * 100, 0)}% | ${cell(f.maker_share * 100, 0)}% | ${cell(f.fee_bps)} | ${cell(f.slippage_bps)} | ${cell(f.markout5_bps)} | ${cell(f.markout30_bps)} | ${cell(f.unfilled_cost_bps)} | ${cell(f.cost_at_send_bps)} | ${cell(f.cost_after_30s_bps)} | ${cell(f.cost_after_30s_bps === null ? null : f.cost_after_30s_bps * 100, 0)} | ${cell(f.median_seconds, 1)} | ${cell(f.median_spread_bps)} |`)].join("\n");
}

async function report() {
  const { text, rows } = await journal();
  writeFileSync(path.join(OUT, "journal.csv"), text);
  const figures = summarize(rows);
  writeFileSync(path.join(OUT, "summary.json"), JSON.stringify({ at: new Date().toISOString(), usd: USD, slots: SLOTS, slot_s: SLOT_MS / 1000, maker_cap_s: MAKER_CAP_MS / 1000, twap_min: TWAP_MIN, urgency: URGENCY, figures }, null, 2));
  writeFileSync(path.join(OUT, "summary.md"), `${table(figures)}\n`);
  return figures;
}

// ---- the run ----------------------------------------------------------------------------------
const health = await (await fetch(`${URL_DESK}/api/health`)).json();
await signIn();
const info = await desk("/api/journal?range=session");
if (info.mode !== "paper") throw new Error(`the desk says mode "${info.mode}": this script places paper orders only`);
log("desk:", health.version ?? "?", info.network, info.mode);
if (CHASE_HL) await openDoor();
listen();
for (const coin of COINS) await desk("/api/select", { coin });
await sleep(8_000);
for (const coin of COINS) if (!tops.get(coin).length) throw new Error(`no book top heard for ${coin}`);

/** One market's run: in every slot the three methods start together; TWAP takes the other side. */
async function market(coin, index) {
  await sleep(index * 3_000);
  const work = [];
  const start = Date.now();
  for (let slot = 0; slot < SLOTS; slot += 1) {
    await sleep(Math.max(0, start + slot * SLOT_MS - Date.now()));
    const buy = slot % 2 === 0;
    work.push(taker(coin, slot, buy), passiveTwap(coin, slot, !buy));
    // the maker starts a moment later: its order is not the one that reads the book the taker just took
    work.push(sleep(5_000).then(() => smartMaker(coin, slot, buy)));
    // Chase HL starts with the Smart Maker, on the same side: the two are compared slot by slot
    if (CHASE_HL) work.push(sleep(5_000).then(() => chaseHl(coin, slot, buy)));
    log(coin, `slot ${slot + 1}/${SLOTS}`);
  }
  await Promise.all(work);
}

const every = setInterval(() => report().catch((error) => log("report:", error.message)), 60_000);
await Promise.all(COINS.map(market));
log("orders done; waiting for the last markouts");
await sleep(40_000);
clearInterval(every);
const figures = await report();
stopping = true;
console.log(table(figures));
process.exit(0);
