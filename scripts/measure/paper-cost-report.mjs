// The tables of a paper-cost.mjs run, recomputed from what the run saved (orders.jsonl and the
// desk's journal.csv), for one run or for several side by side (one desk per market):
//
//   node scripts/measure/paper-cost-report.mjs <dir> [<dir> ...] [--md <file>] [--json <file>]
//
// Every figure is a sum of dollars over a sum of dollars (volume-weighted), in bps. The +- column is
// the standard error of the per-order cost after 30 s (unweighted, over the orders that filled): how
// far the mean of this many orders moves by chance. A difference smaller than about two of them is noise.
//
// The columns:
//   fee          what the fills paid: exchange fee plus builder fee
//   slip         fill price against the mid when the order was sent, signed as a cost
//   markout      mid 5 s / 30 s after each fill against the fill price, signed as a gain
//   unfilled     for what did not fill before the cap: mid at cancel against mid at send, as a cost on the asked size
//   at send      fee + slip: the cost against the price the decision was taken at
//   after 30 s   fee - markout 30 s: the cost against the price half a minute after each fill

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { claimFills } from "./fills.mjs";

const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const dirs = argv.filter((word, i) => !word.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
if (!dirs.length) throw new Error("give the output folder(s) of paper-cost.mjs");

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

const num = (value) => (value === undefined || value === "" ? null : Number(value));

/** One order with what its fills came to, in dollars. */
function measure(order, fills) {
  const sign = order.side === "buy" ? 1 : -1;
  const size = order.size ?? 0;
  const out = { ...order, fills: fills.length, asked: order.mid ? size * order.mid : 0, filled: 0, maker: 0, fee: 0, builder: 0, slip: 0, m5: 0, m5_on: 0, m30: 0, m30_on: 0, unfilled: 0, seconds: null };
  let got = 0;
  for (const fill of fills) {
    const notional = Number(fill.notional_usd);
    got += Number(fill.size);
    out.filled += notional;
    if (fill.liquidity.toLowerCase() === "maker") out.maker += notional;
    out.fee += num(fill.fee_usd) ?? 0;
    out.builder += num(fill.builder_fee_usd) ?? 0;
    if (order.mid) out.slip += (Number(fill.price) - order.mid) * sign * Number(fill.size);
    if (num(fill.markout_5s_usd) !== null) (out.m5 += num(fill.markout_5s_usd)), (out.m5_on += notional);
    if (num(fill.markout_30s_usd) !== null) (out.m30 += num(fill.markout_30s_usd)), (out.m30_on += notional);
  }
  if (order.mid && order.cancel_mid && size > got) out.unfilled = (order.cancel_mid - order.mid) * sign * (size - got);
  if (fills.length) out.seconds = (Math.max(...fills.map((f) => Date.parse(f.time_utc))) - order.sent) / 1000;
  // the order's own cost after 30 s, when every one of its fills has its markout
  out.after30_bps = out.filled > 0 && Math.abs(out.m30_on - out.filled) < 0.01 ? ((out.fee - out.m30) / out.filled) * 1e4 : null;
  return out;
}

const all = [];
const windows = [];
for (const dir of dirs) {
  const ordersFile = path.join(dir, "orders.jsonl");
  const journalFile = path.join(dir, "journal.csv");
  if (!existsSync(ordersFile) || !existsSync(journalFile)) throw new Error(`${dir}: orders.jsonl or journal.csv is missing`);
  const orders = readFileSync(ordersFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const rows = parseCsv(readFileSync(journalFile, "utf8"));
  const fills = claimFills(rows, orders);
  for (const order of orders) all.push({ ...(order.error ? { ...order, failed: true } : measure(order, fills.get(order))), run: dir });
  windows.push([Math.min(...orders.map((o) => o.sent)), Math.max(...orders.map((o) => o.ended ?? o.sent))]);
}

const median = (values) => {
  const sorted = values.filter((v) => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};
const bps = (usd, on) => (on > 0 ? (usd / on) * 1e4 : null);

const METHODS = ["taker", "smart_maker", "chase_hl", "passive_twap"];
const coins = [...new Set(all.map((o) => o.coin))];
// the three crypto perps as one group: the markets the 1.3 cost target is set on
const CRYPTO = ["BTC", "ETH", "HYPE"];
const GROUP = "BTC+ETH+HYPE";
const groups = [...coins, ...(CRYPTO.every((c) => coins.includes(c)) && coins.length > 3 ? [GROUP] : []), "all"];
const inGroup = (o, coin) => coin === "all" || o.coin === coin || (coin === GROUP && CRYPTO.includes(o.coin));
const figures = [];
for (const method of METHODS) {
  for (const coin of groups) {
    const chosen = all.filter((o) => o.method === method && inGroup(o, coin));
    if (!chosen.length) continue;
    const good = chosen.filter((o) => !o.failed);
    const sum = (key) => good.reduce((total, o) => total + o[key], 0);
    const own = good.map((o) => o.after30_bps).filter((v) => v !== null);
    const mean = own.reduce((a, b) => a + b, 0) / (own.length || 1);
    const se = own.length > 1 ? Math.sqrt(own.reduce((a, b) => a + (b - mean) ** 2, 0) / (own.length - 1) / own.length) : null;
    const fee = bps(sum("fee"), sum("filled"));
    const slip = bps(sum("slip"), sum("filled"));
    const m30 = bps(sum("m30"), sum("m30_on"));
    figures.push({
      method,
      coin,
      orders: chosen.length,
      failed: chosen.length - good.length,
      buys: good.filter((o) => o.side === "buy").length,
      fill_rate: sum("asked") > 0 ? sum("filled") / sum("asked") : null,
      maker_share: sum("filled") > 0 ? sum("maker") / sum("filled") : null,
      filled_usd: sum("filled"),
      fee_bps: fee,
      builder_bps: bps(sum("builder"), sum("filled")),
      slip_bps: slip,
      markout5_bps: bps(sum("m5"), sum("m5_on")),
      markout30_bps: m30,
      unfilled_bps: bps(sum("unfilled"), sum("asked")),
      at_send_bps: fee !== null && slip !== null ? fee + slip : null,
      after30_bps: fee !== null && m30 !== null ? fee - m30 : null,
      after30_se_bps: se,
      usd_per_million_after30: fee !== null && m30 !== null ? (fee - m30) * 100 : null,
      median_seconds: median(good.map((o) => o.seconds)),
      median_spread_bps: median(good.map((o) => o.spread_bps)),
    });
  }
}

const cell = (value, digits = 2) => (value === null || value === undefined || !Number.isFinite(value) ? "-" : value.toFixed(digits));
const name = { taker: "Taker (IOC)", smart_maker: "Smart Maker", chase_hl: "Chase HL", passive_twap: "Passive TWAP" };
const lines = figures.map((f) => `| ${name[f.method]} | ${f.coin} | ${f.orders}${f.failed ? ` (${f.failed} failed)` : ""} | ${cell(f.fill_rate === null ? null : f.fill_rate * 100, 0)}% | ${cell(f.maker_share === null ? null : f.maker_share * 100, 0)}% | ${cell(f.fee_bps)} | ${cell(f.slip_bps)} | ${cell(f.markout5_bps)} | ${cell(f.markout30_bps)} | ${cell(f.unfilled_bps)} | ${cell(f.at_send_bps)} | ${cell(f.after30_bps)} ± ${cell(f.after30_se_bps)} | ${cell(f.usd_per_million_after30, 0)} | ${cell(f.median_seconds, 1)} | ${cell(f.median_spread_bps)} |`);
const from = new Date(Math.min(...windows.map((w) => w[0]))).toISOString().slice(0, 16);
const to = new Date(Math.max(...windows.map((w) => w[1]))).toISOString().slice(11, 16);
const table = `Window: ${from}-${to} UTC. Orders of $${Math.round(median(all.filter((o) => !o.failed).map((o) => o.asked)) ?? 0)}, buys and sells in turn.\n\n| way | market | orders | filled | maker | fee bps | slip bps | markout 5 s | markout 30 s | unfilled bps | at send bps | after 30 s bps | $ per $1M after 30 s | median s | spread bps |\n|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|\n${lines.join("\n")}\n`;
// The Smart Maker against the taker order of the same run, market, slot and side: the mean of the
// differences of their costs after 30 s, and its standard error (pairs with both orders filled).
const versus = [];
const done = (o) => !o.failed && o.after30_bps !== null;
for (const against of ["taker", "chase_hl"]) {
  for (const coin of groups) {
    const diffs = [];
    for (const maker of all.filter((o) => o.method === "smart_maker" && done(o) && inGroup(o, coin))) {
      const other = all.find((o) => o.method === against && done(o) && o.coin === maker.coin && o.side === maker.side && o.slot === maker.slot && o.run === maker.run);
      if (other) diffs.push(maker.after30_bps - other.after30_bps);
    }
    if (diffs.length < 2) continue;
    const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length;
    const se = Math.sqrt(diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / (diffs.length - 1) / diffs.length);
    versus.push({ against, coin, pairs: diffs.length, diff_bps: mean, se_bps: se, ratio: se > 0 ? mean / se : null });
  }
}
const versusText = ["taker", "chase_hl"]
  .filter((against) => versus.some((v) => v.against === against))
  .map((against) => `\nSmart Maker against ${name[against]}, the same slots (cost after 30 s, bps; below zero: the Smart Maker is cheaper):\n\n| market | pairs | difference | SE | difference / SE |\n|---|--:|--:|--:|--:|\n${versus.filter((v) => v.against === against).map((v) => `| ${v.coin} | ${v.pairs} | ${cell(v.diff_bps)} | ${cell(v.se_bps)} | ${cell(v.ratio, 1)} |`).join("\n")}\n`)
  .join("");
if (flag("--md")) writeFileSync(flag("--md"), table + versusText);
if (flag("--json")) writeFileSync(flag("--json"), JSON.stringify({ from, to, figures, versus }, null, 2));
console.log(table + versusText);
