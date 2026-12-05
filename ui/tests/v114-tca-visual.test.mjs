// v1.1.4, Post-Trade TCA in a real browser, on the desk's simulated core:
//
// 1. the header's SESSION FEE SAVINGS chip and the card's SAVED BY MAKER FILLS row print the same string for
//    a session of maker fills of several kinds of order (and the Execution Scorecard's first row says it too),
//    the card labels its period, and a range other than the session is not mistaken for the header's number;
// 2. AVG WIN x wins + AVG LOSS x losses is the NET P&L shown, to the cent, when nothing is open, and when
//    something is open the footnote says what the net holds that no closed trade does.
//
// At 1920x1080, 1440x900 and 1280x720: nothing clipped, nothing overlapping. KERF_SHOTS=<folder> saves a
// screenshot of each case. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { analyticsOf } from "../src/demo/analytics.ts";
import { analyticsMoney } from "../src/analytics.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v114-tca");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const DOCK_FOLD = "kerf.analytics.tca.dock";
const near = (a, b, eps) => Math.abs(a - b) < eps;

/** What a session leaves behind: maker fills from a Smart Maker, a ladder, a passive TWAP, a spot Smart Maker and a 1-click limit, then taker closes. */
async function stage() {
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0 });
  await desk.post("/api/ladder/start", { coin: "ETH", is_buy: false, orders: 5, start_bps: 0, end_bps: 50, total_usd: 2000 });
  await desk.post("/api/twap/start", { coin: "BTC", is_buy: true, usd: 3000, duration_min: 3 });
  await desk.post("/api/chase/start", { coin: "@107", is_buy: true, usd: 800, offset_ticks: 0 });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.page.evaluate(() => {
    const sim = window.__KERF_SANDBOX__.desk();
    const m = sim.byCoin.get("HYPE");
    sim.request("POST", "/api/oneclick/order", { coin: "HYPE", is_buy: true, px: m.bid, usd: 300 });
  });
  await desk.run(700);
}

/** Stops every engine and closes every perp position at market, so nothing is open. */
async function flatten() {
  await desk.post("/api/cancel-all", {});
  await desk.run(5);
  const open = (await desk.state()).positions.filter((p) => Number(p.szi) !== 0);
  for (const position of open) await desk.post("/api/positions/close", { coin: position.coin, fraction: 1, maker: false });
  await desk.run(20);
}

async function openAnalytics({ width, height }) {
  await desk.open({ width, height, prefs: { [DOCK_FOLD]: "open" } });
}

async function showAnalytics({ audit = true } = {}) {
  await desk.bottomTab("^Analytics");
  await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-metric='net']") !== null, { what: "the analytics answer" });
  // a session with no fill has no cards to read
  if (audit) await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-tca-row='maker_saved']") !== null, { what: "the audit's fee card" });
  // The view asks the core again 400 ms after the session's fill count moves (and every 10 s). A view that was open while the trades were staged may
  // still print the answer from before the last fills: wait until its Net P&L is the core's answer of now.
  const net = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/analytics?range=session").body.data.metrics.net_usd);
  await desk.page.waitFor((text) => document.querySelector("[data-analytics-view] [data-metric='net'] span:last-child")?.textContent.replace(/\s+/g, " ").trim() === text, { args: [analyticsMoney(net)], what: `the view on the core's answer of now (Net P&L ${analyticsMoney(net)})`, timeout: 15_000 });
  await desk.frame();
}

/** The fee savings are a row of Desk Health since v1.2.1: the popover is opened (when it is not) to read them. */
const ensureFees = async () => {
  if (await desk.exists("[data-savings-value]")) return;
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector("[data-savings-value]") !== null, { what: "the fee savings row" });
};

/** The header's figure, the audit's row and the metrics, as the page prints them. */
const read = async () => {
  await ensureFees();
  const figures = await readNow();
  await closeFees();
  return figures;
};
/** Desk Health is an overlay: it is closed before the layout is probed, so it is not counted as a control lying over the screen under it. */
const closeFees = async () => {
  if (!(await desk.exists('[role="dialog"][aria-label="Desk Health & Guardrails"]'))) return;
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]') === null, { what: "Desk Health closed" });
};
const readNow = () =>
  desk.page.evaluate(() => {
    const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
    const row = document.querySelector("[data-analytics-view] [data-tca-row='maker_saved']");
    const metric = (key) => txt(document.querySelector(`[data-analytics-view] [data-metric='${key}'] span:last-child`));
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    return {
      header: txt(document.querySelector("[data-savings-value]")),
      card: txt(row?.querySelector("[data-tca-value]")),
      cardLabel: txt(row?.querySelector("span")),
      scope: txt(row?.querySelector("[data-tca-scope]")),
      cardTitle: row?.title ?? null,
      cardMissing: row?.dataset.missing ?? null,
      rowRect: rect(row),
      scopeRect: rect(row?.querySelector("[data-tca-scope]")),
      valueRect: rect(row?.querySelector("[data-tca-value]")),
      cardBox: rect(row?.closest("[data-tca-card]")),
      net: metric("net"),
      winRate: metric("win_rate"),
      avgWin: metric("avg_win"),
      avgLoss: metric("avg_loss"),
      expectancy: metric("expectancy"),
      note: txt(document.querySelector("[data-analytics-view] [data-analytics-open-costs]")),
      noteRect: rect(document.querySelector("[data-analytics-view] [data-analytics-open-costs]")),
      core: window.__KERF_SANDBOX__.desk().state().session.fee_savings_usd,
    };
  });

/** "-$2.69" -> -2.69, "+$1,234.50" -> 1234.5, "—" -> null */
const dollars = (text) => {
  if (text == null || !/\d/.test(text)) return null;
  const sign = text.trim().startsWith("-") ? -1 : 1;
  return sign * Number(text.replace(/[^0-9.]/g, ""));
};

/** "33.3% · 1W 2L" -> [1, 2] */
const record = (text) => {
  const m = /(\d+)W (\d+)L/.exec(text ?? "");
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
};

for (const [width, height] of SIZES) {
  test(`${width}x${height}: SESSION FEE SAVINGS in the header and SAVED BY MAKER FILLS in the audit are the same string, and the scorecard says it too`, { skip }, async () => {
    await openAnalytics({ width, height });
    await stage();
    await showAnalytics();
    // the audit asks once the tab opens: it has every fill of the staged session
    await ensureFees();
    await desk.page.waitFor(() => {
      const card = document.querySelector("[data-analytics-view] [data-tca-row='maker_saved'] [data-tca-value]")?.textContent.trim();
      return card && card === document.querySelector("[data-savings-value]")?.textContent.trim();
    }, { what: "the card to read what the header reads", timeout: 12000 });
    const at = `${width}x${height}`;
    const s = await read();
    assert.ok((await desk.state()).session.fills >= 5, "the session has fills");
    assert.notEqual(s.header, "—");
    assert.equal(s.card, s.header, `${at}: the card and the header print one string`);
    assert.match(s.header, /^[+-]\$\d[\d,]*\.\d{2,4}$/);
    assert.ok(near(dollars(s.header), s.core, Math.abs(s.core) < 0.01 ? 0.00005 + 1e-9 : 0.005 + 1e-9), `${at}: ${s.header} is the core's ${s.core}`);
    assert.equal(s.scope, "session", "the card says which period it is");
    assert.match(s.cardTitle, /same number as Fee savings in Desk Health/);
    assert.equal(s.cardMissing, "0");
    // the figure of the maker fills of every kind of order (Smart Maker, ladder, TWAP, 1-click limit): more than a Smart Maker alone saved
    const owners = await desk.page.evaluate(() => {
      const lines = window.__KERF_SANDBOX__.desk().csv().trimEnd().split("\n");
      const head = lines[0].split(",");
      return [...new Set(lines.slice(1).map((l) => l.split(",")).filter((r) => r[head.indexOf("trade_id")] !== "" && r[head.indexOf("liquidity")] === "maker").map((r) => r[head.indexOf("owner")]))];
    });
    assert.ok(owners.length >= 3, `maker fills of ${owners.length} different orders: ${owners}`);
    // the row holds: label, period tag and value side by side inside the card
    assert.ok(s.scopeRect && s.valueRect && s.cardBox, "the row has its parts");
    assert.ok(s.scopeRect.right <= s.valueRect.left + 1, `${at}: the period tag does not run into the value`);
    assert.ok(s.rowRect.left >= s.cardBox.left - 1 && s.rowRect.right <= s.cardBox.right + 1, `${at}: the row stays inside its card`);
    assert.ok(s.valueRect.right <= s.cardBox.right + 1 && s.valueRect.left >= s.cardBox.left, `${at}: the value is whole`);
    await shot(`v114-card-${width}x${height}`);
    await desk.probe(`the fee card at ${at}`);

    // the header opens the Execution Scorecard: its first row is the same figure, and the engines' own saving is named for what it is
    await ensureFees();
    await desk.page.click(() => document.querySelector('[data-health-row="fees"]'));
    await desk.page.waitFor(() => document.querySelector("[data-scorecard-fee-savings]") !== null, { what: "the scorecard" });
    const card = await desk.page.evaluate(() => ({
      row: document.querySelector("[data-scorecard-fee-savings]").textContent.trim(),
      labels: [...document.querySelectorAll('[aria-label="Execution scorecard"] [title]')].map((el) => el.querySelector("span")?.textContent.trim()).filter(Boolean),
    }));
    assert.equal(card.row, s.header, `${at}: the scorecard's fee savings is the header's`);
    assert.ok(card.labels.includes("Fee savings"), card.labels.join(" | "));
    assert.ok(card.labels.includes("Tasks vs taker (price + fee)"), "the engines' price + fee figure keeps its own name");
    assert.ok(!card.labels.includes("Maker vs taker fees"), "the old label that said fee savings for another number is gone");
    await shot(`v114-scorecard-${width}x${height}`);
    // (the panel is an overlay that covers what is under the header by design: it is checked on its own, not against the tabs it covers)
    const panel = await desk.page.evaluate(() => {
      const r = document.querySelector('[aria-label="Execution scorecard"]').getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
    assert.ok(panel.left >= 0 && panel.right <= width && panel.top >= 0 && panel.bottom <= height, `${at}: the scorecard is inside the window ${JSON.stringify(panel)}`);
    await desk.key("Escape");

    // any other period is labelled, and is not the session's figure by name
    await desk.press("^7D$", "[data-analytics-view]");
    await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-tca-scope]")?.textContent.trim() === "7 days", { what: "the 7 day audit" });
    const week = await read();
    assert.equal(week.scope, "7 days");
    assert.match(week.cardTitle, /not the session/);
    assert.equal(week.header, s.header, "the header is the session's whatever range the tab shows");
    // the sandbox's 7 days hold this visit's fills: the same dollars
    assert.equal(week.card, s.header);
    await desk.press("^Session$", "[data-analytics-view]");
    await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-tca-scope]")?.textContent.trim() === "session", { what: "back to the session" });
    assert.deepEqual(desk.page.errors, []);
  });
}

for (const [width, height] of SIZES) {
  test(`${width}x${height}: a session flat at the end: AVG WIN x wins + AVG LOSS x losses is the NET P&L shown, to the cent`, { skip }, async () => {
    await openAnalytics({ width, height });
    await stage();
    await flatten();
    assert.equal((await desk.state()).positions.filter((p) => Number(p.szi) !== 0).length, 0, "nothing is open");
    await showAnalytics();
    const at = `${width}x${height}`;
    const s = await read();
    const [wins, losses] = record(s.winRate);
    assert.ok(wins + losses >= 2, `${at}: closed trades (${s.winRate})`);
    const net = dollars(s.net);
    const won = (dollars(s.avgWin) ?? 0) * wins;
    const lost = (dollars(s.avgLoss) ?? 0) * losses;
    // the figures are printed rounded (four decimals under $1, cents above): their products are within that rounding of the net
    assert.ok(near(won + lost, net, 0.005 * (wins + losses) + 0.0001), `${at}: ${s.avgWin} x ${wins} + ${s.avgLoss} x ${losses} = ${won + lost}, NET P&L ${s.net}`);
    // and exactly, in the core's own answer
    const answer = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/analytics?range=session").body.data.metrics);
    assert.ok(near((answer.avg_win_usd ?? 0) * answer.wins + (answer.avg_loss_usd ?? 0) * answer.losses, answer.net_usd, 1e-9), "exact in the answer");
    assert.ok(near(answer.closed_net_usd + answer.open_costs_usd, answer.net_usd, 1e-9));
    assert.ok(near(answer.open_costs_usd, 0, 1e-6), `nothing is open: ${answer.open_costs_usd}`);
    assert.equal(s.note, null, "no footnote when nothing is left over");
    await shot(`v114-flat-${width}x${height}`);
    await desk.probe(`the flat metrics at ${at}`);
    assert.deepEqual(desk.page.errors, []);
  });
}

/** The three losses of the brief, with an entry fee, an exit fee and funding on each: three times -$2.69 is -$8.07. */
function threeLosses() {
  const fills = [];
  const fundings = [];
  const base = Date.now() - 3_600_000;
  for (const t of [0, 600_000, 1_200_000]) {
    fills.push({ t: base + t, usd: 100, maker: false, fee: 0.05, realized: 0, feeInKind: false, coin: "BTC", isBuy: true, sz: 1, spot: false });
    fundings.push({ t: base + t + 3_000, usdc: -0.1, coin: "BTC" });
    fills.push({ t: base + t + 5_000, usd: 100, maker: false, fee: 0.04, realized: -2.5, feeInKind: false, coin: "BTC", isBuy: false, sz: 1, spot: false });
  }
  return { base, fills, fundings };
}

/** The page's core answers the analytics route with this answer (the range echoed) from now on. */
const feedAnalytics = (data) =>
  desk.page.evaluate((d) => {
    const sandbox = window.__KERF_SANDBOX__.desk();
    const original = sandbox.request.bind(sandbox);
    sandbox.request = (method, url, body) => {
      if (method === "GET" && url.startsWith("/api/analytics?")) return { status: 200, body: { ok: true, data: { ...d, range: new URLSearchParams(url.split("?")[1]).get("range") } } };
      return original(method, url, body);
    };
  }, data);

for (const [width, height] of SIZES) {
  test(`${width}x${height}: 0 wins 3 losses with entry and exit fees and funding: 3 x AVG LOSS is NET P&L, to the cent, and no footnote`, { skip }, async () => {
    const { base, fills, fundings } = threeLosses();
    const answer = analyticsOf({ fills, fundings, from_ms: base - 1000, to_ms: Date.now(), network: "mainnet", account: null, mode: "paper" }, "session");
    await openAnalytics({ width, height });
    await feedAnalytics(answer);
    await showAnalytics({ audit: false });
    const at = `${width}x${height}`;
    const s = await read();
    assert.equal(s.winRate, "0.0% · 0W 3L");
    assert.equal(s.avgLoss, "-$2.69");
    assert.equal(s.avgWin, "—");
    assert.equal(s.net, "-$8.07");
    assert.equal(s.expectancy, "-$2.69");
    assert.ok(near(3 * dollars(s.avgLoss), dollars(s.net), 0.01), `${at}: 3 x ${s.avgLoss} is ${s.net}`);
    assert.equal(s.note, null, "nothing open: no footnote");
    await shot(`v114-0w3l-${width}x${height}`);
    await desk.probe(`0W 3L at ${at}`);
  });

  test(`${width}x${height}: a position still open: the footnote says what the net holds that no closed trade does, and closed + open = net`, { skip }, async () => {
    const base = Date.now() - 3_600_000;
    const trade = (t, isBuy, sz, fee, realized) => ({ t: base + t, usd: sz * 100, maker: false, fee, realized, feeInKind: false, coin: "BTC", isBuy, sz, spot: false });
    // 2 opened (fee 0.20), 1 closed at +0.50 (fee 0.10) with 0.06 of funding paid while open: half of the entry fee and funding wait with what is left
    const fills = [trade(0, true, 2, 0.2, 0), trade(600_000, false, 1, 0.1, 0.5)];
    const fundings = [{ t: base + 300_000, usdc: -0.06, coin: "BTC" }];
    const answer = analyticsOf({ fills, fundings, from_ms: base - 1000, to_ms: Date.now(), network: "mainnet", account: null, mode: "paper" }, "session");
    assert.ok(near(answer.metrics.open_costs_usd, -0.13, 1e-9), String(answer.metrics.open_costs_usd));
    await openAnalytics({ width, height });
    await feedAnalytics(answer);
    await showAnalytics({ audit: false });
    const at = `${width}x${height}`;
    await desk.page.evaluate(() => document.querySelector("[data-analytics-view] [data-analytics-open-costs]")?.scrollIntoView({ block: "nearest" }));
    await desk.frame();
    const s = await read();
    // 0.5 - 0.1 - (0.10 fee + 0.03 funding) = 0.27 won; the other half, -0.13, waits: the net is 0.14
    assert.equal(s.net, "+$0.1400");
    assert.equal(s.avgWin, "+$0.2700");
    assert.match(s.note ?? "", /^Still open: -\$0\.1300 of entry fees and funding is in the net P&L but in no closed trade yet\. Closed trades \+\$0\.2700 \+ open -\$0\.1300 = net P&L \+\$0\.1400\.$/);
    assert.ok(near(dollars(s.avgWin) * 1 + (dollars(s.note.match(/open (-\$[\d.]+)/)[1])), dollars(s.net), 1e-9), "closed + open = net");
    // the footnote is whole: inside the window, nothing cut
    assert.ok(s.noteRect.left >= 0 && s.noteRect.right <= width, `${at}: inside the window`);
    assert.ok(s.noteRect.bottom <= height, `${at}: on screen`);
    await shot(`v114-open-${width}x${height}`);
    await desk.probe(`the footnote at ${at}`);
  });
}
