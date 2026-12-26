// How close the desk's estimates come, measured on a running PAPER desk: orders of one market sent one after another, each
// with the estimate the desk made for it, and at the end the desk's own count of estimate against fills
// (`GET /api/cost/accuracy`). It places PAPER orders only: it refuses to start unless the desk says it is paper.
//
//   node scripts/measure/estimate-fact.mjs --url http://127.0.0.1:8981 --secret <kerf-ui-8981.secret> --out <dir>
//        --coin BTC [--orders 110] [--gap-s 20] [--usd 1000] [--urgency normal] [--taker-every 6] [--cap-s 120]
//
// Every order is a Smart Maker of the urgency given, buys and sells in turn; every `--taker-every`-th one is a market order
// (0: none). A Smart Maker that has not filled within `--cap-s` is canceled: its receipt compares the part that filled.
// Node 22 or newer, no dependencies. Output in <dir>: accuracy.json (the desk's answer) and summary.md.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((out, word, i, all) => (word.startsWith("--") ? [...out, [word.slice(2), all[i + 1]]] : out), []),
);
const URL_DESK = args.url ?? "http://127.0.0.1:8981";
const COIN = args.coin ?? "BTC";
const ORDERS = Number(args.orders ?? 110);
const GAP_MS = Number(args["gap-s"] ?? 20) * 1000;
const USD = Number(args.usd ?? 1000);
const URGENCY = args.urgency ?? "normal";
const TAKER_EVERY = Number(args["taker-every"] ?? 6);
const CAP_MS = Number(args["cap-s"] ?? 120) * 1000;
const OUT = args.out;
if (!OUT || !args.secret) throw new Error("--out and --secret are required");
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...words) => console.log(new Date().toISOString().slice(11, 19), ...words);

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
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${route}: HTTP ${answer.status}: ${text.slice(0, 200)}`);
  }
  if (!answer.ok || json.ok === false) throw new Error(`${route}: ${json.error?.message ?? json.error ?? answer.status}`);
  return json.data ?? json.result ?? json;
}

/** The newest estimated order of the session, when it is this market's and was made at or after `since`. */
async function newest(since) {
  const { rows } = await desk("/api/cost/accuracy?range=session&limit=3");
  return rows.find((row) => row.coin === COIN && row.t_ms >= since - 2_000) ?? null;
}

async function smartMaker(isBuy) {
  const sent = Date.now();
  const { id } = await desk("/api/chase/start", { coin: COIN, is_buy: isBuy, usd: USD, size: null, offset_ticks: 0, max_chase_bps: 50, slice_usd: null, reduce_only: false, shield_enabled: true, exchange_stop: null, stealth: false, split: false, zero_overfill: false, urgency: URGENCY });
  let row = null;
  while (Date.now() < sent + CAP_MS) {
    await sleep(2_000);
    row = await newest(sent);
    if (row && row.filled_pct >= 99.9) return { row, capped: false };
  }
  await desk("/api/chase/cancel", { id }).catch(() => {});
  return { row, capped: true };
}

async function taker(isBuy) {
  const sent = Date.now();
  await desk("/api/order/market", { coin: COIN, is_buy: isBuy, usd: USD });
  await sleep(2_000);
  return { row: await newest(sent), capped: false };
}

const fmt = (value, digits = 2) => (value == null ? "—" : value.toFixed(digits));

async function main() {
  await signIn();
  const hello = await fetch(`${URL_DESK}/api/health`).then((answer) => answer.json()).catch(() => null);
  const info = await desk("/api/journal?range=session");
  if (info.mode !== "paper") throw new Error(`the desk is in ${info.mode} mode: this script places orders on a PAPER desk only`);
  log(`PAPER desk on ${info.network}${hello?.version ? `, kerf ${hello.version}` : ""}: ${ORDERS} orders of ${COIN}, $${USD}, urgency ${URGENCY}`);
  let capped = 0;
  let failed = 0;
  for (let i = 0; i < ORDERS; i++) {
    const started = Date.now();
    const isBuy = i % 2 === 0;
    const market = TAKER_EVERY > 0 && i % TAKER_EVERY === TAKER_EVERY - 1;
    try {
      const { row, capped: cut } = market ? await taker(isBuy) : await smartMaker(isBuy);
      capped += cut ? 1 : 0;
      log(`${i + 1}/${ORDERS}`, market ? "taker" : "maker", isBuy ? "buy " : "sell", row ? `est $${fmt(row.expected_usd, 3)} act $${fmt(row.actual_usd, 3)} diff ${fmt(row.diff_bps)} bps (move ${fmt(row.wait_bps)}, apart ${fmt(row.diff_less_wait_bps)}), ${Math.round(row.filled_pct)}%` : "no estimate", cut ? "(capped)" : "");
    } catch (error) {
      failed += 1;
      log(`${i + 1}/${ORDERS} failed: ${error.message}`);
    }
    await sleep(Math.max(1_000, GAP_MS - (Date.now() - started)));
  }
  await sleep(5_000);
  const accuracy = await desk("/api/cost/accuracy?range=session&limit=2000");
  writeFileSync(path.join(OUT, "accuracy.json"), JSON.stringify({ coin: COIN, urgency: URGENCY, usd: USD, capped, failed, ...accuracy }));
  const line = (name, a) => `| ${name} | ${a.orders} | ${a.compared} | ${fmt(a.median_abs_diff_bps)} | ${fmt(a.median_diff_bps)} | ${fmt(a.median_abs_wait_bps)} | ${fmt(a.median_abs_diff_less_wait_bps)} | ${a.in_range_pct == null ? "—" : `${Math.round(a.in_range_pct)}%`} |`;
  const md = [`### ${COIN}: estimate against fact (${URGENCY}, $${USD}, ${capped} capped, ${failed} failed)`, "", "| | orders | filled | median abs miss, bps | median miss, bps | median abs market move while waiting, bps | median abs miss apart from that move, bps | inside p25-p75 |", "|---|---|---|---|---|---|---|---|", line("all", accuracy.total), ...accuracy.by_way.map((row) => line(row.name, row)), ""].join("\n");
  writeFileSync(path.join(OUT, "summary.md"), md);
  console.log(md);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
