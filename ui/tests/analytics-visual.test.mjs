// The ANALYTICS and Alerts tabs of the bottom panel, the reference-feeds badge, the recorder chip
// and the reference quotes in a real browser, on the desk's simulated core: what the numbers on
// screen are, the calendar and its UTC days, the curve and its deepest fall, the stats card on the
// clipboard, the alerts form, and that none of it overflows at 1920x1080, 1536x864 and 1280x720.
// The sandbox is built into a folder of its own, so this file runs next to the other browser tests
// without sharing their build.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import { deskMoment } from "../src/deskTime.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyticsMoney, curveGeometry, drawdownMoney, metricRows } from "../src/analytics.ts";
import { findBrowser, launch, pressBottomTab, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";
import { fuse } from "./timed.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];
const HOUR = 3_600_000;

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-analytics-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1920, height: 1080 });
  // what a test puts in the page's address as ?inject= (JSON) is merged into what the simulated core streams:
  //   hello: fields of hello.zero_trust; recording, reference, reference_contacted, price_alerts: fields of every state
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const raw = new URLSearchParams(location.search).get("inject") || "";
      window.__INJECT__ = raw ? JSON.parse(raw) : {};
      let sandbox;
      Object.defineProperty(window, "__KERF_SANDBOX__", {
        configurable: true,
        get: () => sandbox,
        set: (value) => {
          sandbox = value;
          value.mangle = (message) => {
            const cfg = window.__INJECT__;
            if (message.t === "hello" && cfg.hello) return { ...message, zero_trust: { ...message.zero_trust, ...cfg.hello } };
            if (message.t === "state") {
              const patch = {};
              for (const key of ["recording", "reference", "reference_contacted", "price_alerts"]) if (key in cfg) patch[key] = cfg[key];
              return { ...message, ...patch };
            }
            return message;
          };
        },
      });
    })();`,
  });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function openDesk({ width = 1920, height = 1080, inject = null } = {}) {
  page.errors.length = 0;
  await page.viewport(width, height);
  // what the last test remembered in this browser must not reach the next one
  await page.evaluate(() => localStorage.clear()).catch(() => {});
  await page.goto(`${server.url}/?seed=42&frozen=1${inject ? `&inject=${encodeURIComponent(JSON.stringify(inject))}` : ""}`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
}

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frames();
}

/** Changes what the page's core streams from now on (after the next state it sends). */
async function inject(patch) {
  await page.evaluate((p) => Object.assign(window.__INJECT__, p), patch);
  await run(2);
}

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const requests = (prefix) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith(p)), prefix);
const answerOf = (range = "session") => page.evaluate((r) => window.__KERF_SANDBOX__.desk().request("GET", `/api/analytics?range=${r}`).body.data, range);

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = (pattern, scope = "") => page.click(findButton, pattern, scope);
// a tab of the bottom panel is in the strip or, in a font that needs more room, in its More menu
const bottomTab = (pattern) => pressBottomTab(page, findButton, pattern);

async function typeInto(find, text, ...args) {
  const found = await page.evaluate(`(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return false; el.focus(); el.select(); return true; })()`);
  assert.ok(found, `no field to type into: ${String(find).slice(0, 120)}`);
  await page.cdp("Input.insertText", { text });
  await frames();
}

/** What a session leaves behind: positions opened and closed, so there are closing fills. */
async function trade() {
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  await run(300);
  await post("/api/positions/close", { coin: "HYPE", fraction: 0.5, maker: false });
  await run(60);
  await post("/api/chase/start", { coin: "ETH", is_buy: false, usd: 2500, offset_ticks: 0 });
  await run(300);
  await post("/api/positions/close", { coin: "ETH", fraction: 1, maker: false });
  await run(60);
  await post("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  await run(60);
}

async function openAnalytics() {
  await bottomTab("^Analytics");
  await page.waitFor(() => document.querySelector("[data-analytics-view] [data-metric='net']") !== null, { what: "the analytics answer" });
  await frames();
}

async function openAlerts() {
  await bottomTab("^Alerts");
  await page.waitFor(() => document.querySelector("[data-alert-form]") !== null, { what: "the alerts tab" });
  await frames();
}

const text = () => page.evaluate(() => document.body.innerText);

/** The probe's defects with the window size and what was on screen. */
async function defects(label) {
  return (await page.evaluate(probeLayout)).map((defect) => `${label}: ${defect}`);
}

/** An analytics answer with days in three months, for the calendar. */
function craftedMonths() {
  const day = (date, net, extra = {}) => ({ date, start_ms: Date.parse(`${date}T00:00:00Z`), net_usd: net, realized_usd: net + 0.5, fees_usd: 0.5, funding_usd: 0, fills: 3, closing_fills: 1, volume_usd: 2500, ...extra });
  const days = [day("2026-10-31", 3.5), day("2026-11-01", -1.25), day("2026-11-30", 12), day("2026-12-01", -4)];
  let equity = 0;
  const curve = days.map((d) => [d.start_ms + 5 * HOUR, (equity += d.net_usd)]);
  return {
    range: "all",
    from_ms: 0,
    to_ms: Date.parse("2026-12-02T10:00:00Z"),
    curve,
    days,
    metrics: {
      net_usd: 10.25,
      realized_usd: 12.25,
      fees_usd: 2,
      funding_usd: 0,
      volume_usd: 10_000,
      maker_pct: 60,
      fills: 12,
      closing_fills: 4,
      wins: 2,
      losses: 2,
      win_rate_pct: 50,
      profit_factor: 3.1,
      avg_win_usd: 7.75,
      avg_loss_usd: -2.6,
      expectancy_usd: 2.56,
      largest_win_usd: 12,
      largest_loss_usd: -4,
      max_drawdown_usd: 5.25,
      max_drawdown_from_ms: days[2].start_ms + 5 * HOUR,
      max_drawdown_to_ms: days[3].start_ms + 5 * HOUR,
      best_day: days[2],
      worst_day: days[3],
      active_days: 4,
      winning_days: 2,
      sharpe_active_days: 4.2,
    },
    skipped_lines: 0,
    network: "mainnet",
    account: null,
    mode: "paper",
  };
}

/** Makes the page's core answer `/api/analytics` with this data (the range echoed) from now on. */
const feedAnalytics = (data) =>
  page.evaluate((d) => {
    const desk = window.__KERF_SANDBOX__.desk();
    const original = desk.request.bind(desk);
    desk.request = (method, url, body) => (method === "GET" && url.startsWith("/api/analytics?") ? { status: 200, body: { ok: true, data: { ...d, range: new URLSearchParams(url.split("?")[1]).get("range") } } } : original(method, url, body));
  }, data);

const calendar = () =>
  page.evaluate(() => {
    const root = document.querySelector("[data-analytics-calendar]");
    return {
      month: root.querySelector("[data-calendar-month]").textContent,
      total: root.querySelector("[data-calendar-total]").textContent,
      prev: !root.querySelector('[aria-label="Previous month"]').disabled,
      next: !root.querySelector('[aria-label="Next month"]').disabled,
      cells: [...root.querySelectorAll("[data-day]")].map((cell) => ({ date: cell.dataset.day, inMonth: cell.dataset.inMonth === "1", net: cell.dataset.net === undefined ? null : Number(cell.dataset.net), label: cell.getAttribute("aria-label") })),
    };
  });

// layout

test("layout: the Analytics and Alerts tabs, the header chips and the reference quotes hold at 1920x1080, 1536x864 and 1280x720", { skip }, async () => {
  const found = [];
  const state = {
    hello: { reference_feeds: true, reference_hosts: ["stream.binance.com", "ws-feed.exchange.coinbase.com"] },
    recording: { on: true, dir: "C:\\Users\\me\\.kerf\\recording\\mainnet", written: 48_211, dropped: 5, bytes: 12.3 * 1048576, ring_bytes: 64 * 1048576, segments: 4, first_ms: Date.now() - 3 * HOUR, error: null },
    reference: {
      allowed: true,
      coin: "HYPE",
      note: "read-only public market data: no key, no order",
      error: null,
      quotes: [
        { venue: "Binance", symbol: "HYPEUSDT", bid: 64.1, ask: 64.12, mid: 64.11, basis_bps: -0.4, age_ms: 120, stale: false },
        { venue: "Coinbase", symbol: "HYPE-USD", bid: null, ask: null, mid: null, basis_bps: null, age_ms: null, stale: true },
      ],
    },
    reference_contacted: ["stream.binance.com"],
  };
  for (const busy of [false, true]) {
    for (const [width, height] of VIEWPORTS) {
      await openDesk({ width, height, inject: state });
      if (busy) {
        await trade();
        await post("/api/alerts", { coin: "HYPE", px: 200, note: "range high" });
        await post("/api/alerts", { coin: "BTC", px: 1, way: "down" });
        await run(4);
      }
      const label = `${width}x${height}${busy ? " busy" : " fresh"}`;
      found.push(...(await defects(`${label} · log`)));
      await openAnalytics();
      found.push(...(await defects(`${label} · analytics`)));
      await openAlerts();
      found.push(...(await defects(`${label} · alerts`)));
      if (busy) {
        await bottomTab("^Analytics");
        await page.waitFor(() => document.querySelector("[data-analytics-view] [data-metric='net']") !== null);
        await press("^Expand$");
        await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"] [data-metric="net"]') !== null, { what: "the larger analytics window" });
        await frames();
        // the window covers the desk, whose controls lie under it: the probe is given the window alone
        await page.evaluate(() => {
          const overlay = document.querySelector('[role="dialog"][aria-label="Analytics"]').closest("[data-overlay]");
          document.body.append(overlay);
          document.getElementById("root").style.display = "none";
        });
        found.push(...(await defects(`${label} · analytics expanded`)));
      }
    }
  }
  assert.deepEqual(found, [], `${found.length} layout defects:\n${found.join("\n")}`);
  assert.deepEqual(page.errors, []);
});

// analytics

test("analytics: every figure on screen is the core's answer, with its definition in the tooltip", { skip }, async () => {
  await openDesk();
  await trade();
  await openAnalytics();
  const answer = await answerOf("session");
  assert.ok(answer.metrics.closing_fills >= 2 && answer.curve.length >= 4, "the session has closing fills to show");
  const shown = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-analytics-view] [data-metric]")].map((el) => [el.dataset.metric, { value: el.lastElementChild.textContent, title: el.title }])));
  const rows = metricRows(answer.metrics);
  assert.equal(Object.keys(shown).length, rows.length);
  for (const row of rows) {
    assert.equal(shown[row.key].value, row.value, row.key);
    assert.equal(shown[row.key].title, `${row.label}: ${row.hint}`, row.key);
  }
  assert.match(shown.net.title, /realized P&L minus fees plus funding/i);
  assert.match(shown.net.title, /unrealized/i);
  assert.match(shown.win_rate.title, /closed trade wins when its net beats zero/i);
  assert.match(shown.sharpe.title, /active UTC days/i);
  // the toolbar: the range switch, the network and mode, and the paper label
  const bar = await page.evaluate(() => {
    const view = document.querySelector("[data-analytics-view]");
    return {
      pressed: [...view.querySelectorAll('[aria-label="Analytics range"] button')].map((b) => [b.textContent.trim(), b.getAttribute("aria-pressed")]),
      caption: view.querySelector("[data-analytics-toolbar]").innerText.replace(/\s+/g, " "),
      simulated: view.querySelector("[data-simulated]")?.title ?? null,
      links: [...view.querySelectorAll("a[href]")].map((a) => [a.textContent.trim(), a.getAttribute("href"), a.hasAttribute("download")]),
    };
  });
  assert.deepEqual(bar.pressed, [["Session", "true"], ["Today", "false"], ["7D", "false"], ["30D", "false"], ["All", "false"]]);
  assert.match(bar.caption, /simulated · paper/);
  // v1.2.3: the sandbox says it is one in the bar's chip only; the "Paper · simulated" label of a PAPER desk on real data is tests/v123-fix-visual.test.mjs
  assert.equal(bar.caption.match(/simulated/gi).length, 1, "the made-up market is named once, where a real desk names its network (24.12: the demo said mainnet)");
  assert.equal(bar.simulated, null);
  assert.deepEqual(bar.links, [["Days CSV", "/api/analytics.csv?range=session", true], ["Fills CSV", "/api/journal.csv?range=session", true]]);
  // the curve: its label says where it ends and how deep it fell, and the fall is marked
  const curve = await page.evaluate(() => ({ label: document.querySelector('[data-analytics-curve] svg')?.getAttribute("aria-label"), mark: document.querySelector("[data-drawdown-mark]")?.textContent ?? null }));
  assert.ok(curve.label.includes(`ends at ${analyticsMoney(answer.curve[answer.curve.length - 1][1])}`), curve.label);
  if (answer.metrics.max_drawdown_usd > 0) {
    assert.ok(curve.label.includes(`deepest fall ${drawdownMoney(answer.metrics.max_drawdown_usd)}`), curve.label);
    assert.equal(curve.mark, `max drawdown ${drawdownMoney(answer.metrics.max_drawdown_usd)}`);
  }
  // the days CSV link gives the calendar, the other the fills (the sandbox builds both in the page)
  const csv = await page.evaluate(() => [window.__KERF_SANDBOX__.csv("/api/analytics.csv?range=session"), window.__KERF_SANDBOX__.csv("/api/journal.csv?range=session")]);
  assert.ok(csv[0].startsWith("date_utc,net_usd,realized_usd,fees_usd,funding_usd,fills,closing_fills,volume_usd\n"));
  assert.equal(csv[0].trimEnd().split("\n").length, 1 + answer.days.length);
  assert.ok(csv[1].startsWith("time_utc,trade_id,market"));
  const shownText = await text();
  assert.ok(!/\bNaN\b|Infinity|\bundefined\b|\[object Object\]/.test(shownText), "a broken number on screen");
  assert.deepEqual(page.errors, []);
});

test("analytics: an empty range says so, and the exports stay shut", { skip }, async () => {
  await openDesk();
  await openAnalytics();
  const view = await page.evaluate(() => {
    const el = document.querySelector("[data-analytics-view]");
    return { note: el.querySelector("[data-analytics-curve]").innerText, links: [...el.querySelectorAll("a[href]")].map((a) => [a.textContent.trim(), a.getAttribute("aria-disabled")]), copy: [...el.querySelectorAll("button")].find((b) => /copy card/i.test(b.textContent)).disabled, net: el.querySelector("[data-metric=net]").lastElementChild.textContent, win: el.querySelector("[data-metric=win_rate]").lastElementChild.textContent };
  });
  assert.match(view.note, /No fills or funding in this range/);
  assert.deepEqual(view.links, [["Days CSV", "true"], ["Fills CSV", "true"]]);
  assert.equal(view.copy, false, "the card of an empty range can still be copied");
  assert.equal(view.net, "$0.00");
  assert.equal(view.win, "—");
  assert.deepEqual(page.errors, []);
});

test("analytics: the range switch asks the core, is remembered, and the old numbers wait dimmed", { skip }, async () => {
  await openDesk();
  await trade();
  await openAnalytics();
  assert.equal((await requests("/api/analytics?range=session")).length >= 1, true);
  await press("^7D$", "[data-analytics-view]");
  await page.waitFor(() => document.querySelector('[aria-label="Analytics range"] [aria-pressed="true"]')?.textContent.trim() === "7D");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/analytics?range=7d"), { what: "the 7D request" });
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.analyticsRange")), "7d");
  assert.equal(await page.evaluate(() => document.querySelector("[data-analytics-view] [data-analytics-toolbar] a").getAttribute("href")), "/api/analytics.csv?range=7d");
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-analytics-view] a")[1].getAttribute("href")), "/api/journal.csv?range=7d");
  // reopened on another tab and back: still 7D
  await press("^Execution log");
  await bottomTab("^Analytics");
  await page.waitFor(() => document.querySelector('[aria-label="Analytics range"] [aria-pressed="true"]')?.textContent.trim() === "7D");
  for (const range of ["30D", "All", "Session"]) {
    await press(`^${range}$`, "[data-analytics-view]");
    await page.waitFor((r) => document.querySelector('[aria-label="Analytics range"] [aria-pressed="true"]')?.textContent.trim() === r, { args: [range] });
  }
  assert.equal(await page.evaluate(() => localStorage.getItem("kerf.analyticsRange")), "session");
  // the answer of a range that failed: the error is said, the numbers stay
  await page.evaluate(() => {
    const desk = window.__KERF_SANDBOX__.desk();
    const original = desk.request.bind(desk);
    desk.request = (method, url, body) => (url.startsWith("/api/analytics?") ? { status: 400, body: { ok: false, error: "unknown range 'week' (session, 7d, 30d or all)" } } : original(method, url, body));
  });
  await press("^30D$", "[data-analytics-view]");
  await page.waitFor(() => document.querySelector('[data-analytics-view] [role="alert"]') !== null, { what: "the error line" });
  const failed = await page.evaluate(() => ({ error: document.querySelector('[data-analytics-view] [role="alert"]').textContent, net: document.querySelector("[data-metric=net]") !== null }));
  assert.match(failed.error, /Analytics not loaded: .*unknown range 'week'/);
  assert.equal(failed.net, true, "the last answer stays");
  assert.deepEqual(page.errors, []);
});

test("calendar: a month of UTC days, colour by net, the numbers of a day on hover, months by the arrows within the range", { skip }, async () => {
  await openDesk();
  await openAnalytics();
  await feedAnalytics(craftedMonths());
  // another range asks again and gets the crafted days
  await press("^All$", "[data-analytics-view]");
  // the crafted days, not the simulator's own: in December 2026 itself the calendar shows that month before they arrive
  let cal = await calendar();
  for (const until = Date.now() + fuse(15_000); !(cal.month === "December 2026" && cal.total === "-$4.00") && Date.now() < until; cal = await calendar()) await sleep(50);
  assert.equal(cal.month, "December 2026");
  assert.deepEqual([cal.prev, cal.next], [true, false]);
  // 2026-12-01 is a Tuesday: Monday 30 November leads the grid, dimmed but coloured, and not in December's total
  assert.equal(cal.cells.length, 42);
  assert.equal(cal.cells[0].date, "2026-11-30");
  assert.equal(cal.cells[0].inMonth, false);
  assert.equal(cal.cells[0].net, 12);
  assert.equal(cal.cells[1].date, "2026-12-01");
  assert.equal(cal.cells[1].inMonth, true);
  assert.equal(cal.cells[1].net, -4);
  assert.equal(cal.total, "-$4.00");
  assert.equal(cal.cells.find((c) => c.date === "2026-12-02").net, null);
  assert.equal(cal.cells.find((c) => c.date === "2026-12-02").label, "2026-12-02 UTC: no fills");
  assert.equal(cal.cells[1].label, "2026-12-01 UTC: net -$4.00, 3 fills");
  // colour: red for a loss, green for a gain, stronger for the larger day
  const shades = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-day]")].filter((c) => c.dataset.net !== undefined).map((c) => [c.dataset.day, c.style.backgroundColor])));
  assert.match(shades["2026-12-01"], /^rgba\(236, 97, 107, /);
  assert.match(shades["2026-11-30"], /^rgba\(33, 195, 146, /);
  const alpha = (css) => Number(css.match(/, ([\d.]+)\)$/)[1]);
  // a day of a neighbouring month keeps a weaker tint (0.4 of its own) so that this month's days stand out: the larger day of 30 November is the paler fill
  assert.ok(alpha(shades["2026-11-30"]) < alpha(shades["2026-12-01"]), "a neighbouring month's day is the weaker fill, though it is the larger");
  // and its number is NOT faded (a cell at 40% opacity made it 1.9:1, v1.2.3 audit): full opacity all the way up, the dim grey on a tinted cell, the faintest
  // grey on a neighbour with no fills (no tile), the strong white on this month's day with fills, the dim grey on its day with none
  const inks = await page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll("[data-day]")].map((cell) => {
        const number = cell.firstElementChild;
        let opacity = 1;
        for (let e = number; e; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity);
        return [cell.dataset.day, { ink: getComputedStyle(number).color, opacity, tile: getComputedStyle(cell).backgroundColor }];
      }),
    ),
  );
  assert.deepEqual([inks["2026-11-30"].ink, inks["2026-11-30"].opacity], ["rgb(182, 187, 193)", 1], "a neighbouring day with fills: the dim grey, not faded");
  assert.deepEqual([inks["2026-12-01"].ink, inks["2026-12-01"].opacity], ["rgb(243, 245, 246)", 1]);
  assert.deepEqual([inks["2026-12-02"].ink, inks["2026-12-02"].opacity], ["rgb(182, 187, 193)", 1], "this month's day with no fills: the dim grey, a step above a neighbour's");
  assert.match(inks["2026-12-02"].tile, /^rgb\(14, 16, 18\)$/, "a day of this month with no fills is a tile");
  assert.deepEqual([inks["2027-01-05"].ink, inks["2027-01-05"].opacity], ["rgb(140, 146, 154)", 1], "a neighbouring day with no fills: the faintest grey, not faded");
  assert.equal(inks["2027-01-05"].tile, "rgba(0, 0, 0, 0)", "and no tile");
  // the numbers of a day appear when the pointer rests on it
  const box = await page.evaluate(() => {
    const r = document.querySelector('[data-day="2026-12-01"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse("mouseMoved", box.x, box.y);
  await page.waitFor(() => document.querySelector('[data-day-tip="2026-12-01"]') !== null, { what: "the day's numbers" });
  const tip = await page.evaluate(() => document.querySelector("[data-day-tip]").innerText.replace(/\n/g, " | "));
  assert.equal(tip, "2026-12-01 UTC | Net P&L | -$4.00 | Realized | -$3.50 | Fees | $0.50 | Funding | $0.00 | Fills | 3 (1 closing) | Volume | $2,500.00");
  await page.mouse("mouseMoved", 5, 5);
  await page.waitFor(() => document.querySelector("[data-day-tip]") === null, { what: "the numbers to go" });
  // November: Sunday 1 November leaves six days of October in front; 31 October is dimmed, coloured and not in the total
  await press("^‹$", "[data-analytics-calendar]");
  await page.waitFor(() => document.querySelector("[data-calendar-month]").textContent === "November 2026");
  cal = await calendar();
  assert.deepEqual([cal.prev, cal.next], [true, true]);
  assert.equal(cal.cells[0].date, "2026-10-26");
  assert.equal(cal.cells[5].date, "2026-10-31");
  assert.deepEqual([cal.cells[5].inMonth, cal.cells[5].net], [false, 3.5]);
  assert.equal(cal.cells[6].date, "2026-11-01");
  assert.equal(cal.cells[6].net, -1.25);
  assert.equal(cal.cells.find((c) => c.date === "2026-11-30").net, 12);
  const november = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-day]")].filter((c) => c.dataset.net !== undefined).map((c) => [c.dataset.day, c.style.backgroundColor])));
  assert.ok(alpha(november["2026-11-30"]) > alpha(november["2026-11-01"]), "within one month the larger day is the stronger fill");
  assert.ok(alpha(november["2026-10-31"]) < alpha(november["2026-11-01"]), "31 October (a neighbour) is the weaker fill, though larger than 1 November's loss");
  assert.equal(cal.cells.find((c) => c.date === "2026-12-01").inMonth, false);
  assert.equal(cal.total, "+$10.75");
  // October is the first month with a day: the arrow stops there
  await press("^‹$", "[data-analytics-calendar]");
  await page.waitFor(() => document.querySelector("[data-calendar-month]").textContent === "October 2026");
  cal = await calendar();
  assert.deepEqual([cal.prev, cal.next], [false, true]);
  assert.equal(cal.total, "+$3.50");
  assert.equal(cal.cells.find((c) => c.date === "2026-10-31").inMonth, true);
  // and forward again to the month of the range's end
  await press("^›$", "[data-analytics-calendar]");
  await press("^›$", "[data-analytics-calendar]");
  await page.waitFor(() => document.querySelector("[data-calendar-month]").textContent === "December 2026");
  assert.equal((await calendar()).next, false);
  // a range switch starts the calendar at its last month again
  await press("^‹$", "[data-analytics-calendar]");
  await press("^30D$", "[data-analytics-view]");
  await page.waitFor(() => document.querySelector("[data-calendar-month]")?.textContent === "December 2026");
  assert.deepEqual(page.errors, []);
});

test("curve: the deepest fall is marked from its peak to its bottom, and a point of the curve says its time and value", { skip }, async () => {
  await openDesk();
  await openAnalytics();
  const t0 = Date.parse("2026-11-29T00:00:00Z");
  const curve = [
    [t0 + 1 * HOUR, 1],
    [t0 + 2 * HOUR, 4],
    [t0 + 3 * HOUR, 2],
    [t0 + 4 * HOUR, -1],
    [t0 + 5 * HOUR, 1.5],
    [t0 + 8 * HOUR, 3],
  ];
  const data = craftedMonths();
  await feedAnalytics({ ...data, from_ms: t0, to_ms: t0 + 10 * HOUR, curve, days: [data.days[0]], metrics: { ...data.metrics, net_usd: 3, max_drawdown_usd: 5, max_drawdown_from_ms: t0 + 2 * HOUR, max_drawdown_to_ms: t0 + 4 * HOUR } });
  await press("^7D$", "[data-analytics-view]");
  await page.waitFor(() => document.querySelector("[data-drawdown-mark]") !== null, { what: "the mark of the fall" });
  await frames();
  const svg = await page.evaluate(() => {
    const el = document.querySelector("[data-analytics-curve] svg");
    const mark = document.querySelector("[data-drawdown-mark]");
    const rect = mark.querySelector("rect");
    const line = mark.querySelector("line");
    return { width: Number(el.getAttribute("width")), height: Number(el.getAttribute("height")), label: el.getAttribute("aria-label"), mark: { x: Number(rect.getAttribute("x")), w: Number(rect.getAttribute("width")), x1: Number(line.getAttribute("x1")), y1: Number(line.getAttribute("y1")), x2: Number(line.getAttribute("x2")), y2: Number(line.getAttribute("y2")), text: mark.querySelector("text").textContent } };
  });
  const g = curveGeometry(curve, t0 + 10 * HOUR, { width: svg.width, height: svg.height, left: 46, right: 10, top: 10, bottom: 18 });
  const near = (a, b, what) => assert.ok(Math.abs(a - b) < 0.6, `${what}: ${a} against ${b}`);
  // from the peak (4 at hour 2) to the bottom (-1 at hour 4)
  near(svg.mark.x1, g.x(t0 + 2 * HOUR), "peak x");
  near(svg.mark.y1, g.y(4), "peak y");
  near(svg.mark.x2, g.x(t0 + 4 * HOUR), "bottom x");
  near(svg.mark.y2, g.y(-1), "bottom y");
  near(svg.mark.x, g.x(t0 + 2 * HOUR), "shaded stretch from");
  near(svg.mark.w, g.x(t0 + 4 * HOUR) - g.x(t0 + 2 * HOUR), "shaded stretch width");
  assert.equal(svg.mark.text, "max drawdown -$5.00");
  assert.match(svg.label, /ends at \+\$3\.00, deepest fall -\$5\.00/);
  // a point under the pointer: its time by the desk's clock, with its zone, and its value
  const at = await page.evaluate(() => {
    const r = document.querySelector("[data-analytics-curve] svg").getBoundingClientRect();
    return { left: r.left, top: r.top };
  });
  await page.mouse("mouseMoved", at.left + g.x(t0 + 4 * HOUR), at.top + 40);
  await page.waitFor(() => document.querySelector("[data-analytics-curve] .pointer-events-none") !== null, { what: "the point under the pointer" });
  const tip = await page.evaluate(() => document.querySelector("[data-analytics-curve] div.pointer-events-none").innerText.replace(/\n/g, " | "));
  assert.equal(tip, `${deskMoment(Date.parse("2026-11-29T04:00:00Z"))} | net -$1.00`);
  await page.mouse("mouseMoved", 5, 5);
  assert.deepEqual(page.errors, []);
});

test("copy card: a picture of the stats card goes to the clipboard; the same numbers as text when the browser takes no image", { skip }, async () => {
  await openDesk();
  await trade();
  await openAnalytics();
  const answer = await answerOf("session");
  // a clipboard that keeps what it is given, and reads an image back
  await page.evaluate(() => {
    window.__clip = { items: [], texts: [], fail: false };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async (items) => {
          if (window.__clip.fail) throw new Error("denied");
          const blob = await items[0].getType("image/png");
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement("canvas");
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(bitmap, 0, 0);
          const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
          let other = 0;
          let red = 0;
          let green = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (Math.abs(data[i] - 11) + Math.abs(data[i + 1] - 15) + Math.abs(data[i + 2] - 21) > 60) other += 1;
            if (data[i] > 200 && data[i + 1] < 110 && data[i + 2] < 110) red += 1;
            if (data[i] < 60 && data[i + 1] > 150 && data[i + 2] > 90) green += 1;
          }
          window.__clip.items.push({ type: blob.type, size: blob.size, width: bitmap.width, height: bitmap.height, share: other / (bitmap.width * bitmap.height), red, green });
        },
        writeText: async (value) => {
          if (window.__clip.fail) throw new Error("denied");
          window.__clip.texts.push(value);
        },
      },
    });
  });
  await press("^Copy card$");
  await page.waitFor(() => window.__clip.items.length === 1, { what: "the card on the clipboard" });
  const image = await page.evaluate(() => window.__clip.items[0]);
  assert.equal(image.type, "image/png");
  assert.deepEqual([image.width, image.height], [1280, 720]);
  assert.ok(image.size > 5000, `a card of ${image.size} bytes`);
  assert.ok(image.share > 0.01, `only ${(image.share * 100).toFixed(2)}% of the card is drawn`);
  assert.ok(image.red > 40 || image.green > 40, "the net P&L is drawn in its colour");
  assert.ok(await page.evaluate(() => /Stats card copied as an image/.test(document.body.innerText)), "a toast says so");
  // no image from this browser: the numbers as text
  await page.evaluate(() => {
    window.ClipboardItem = undefined;
  });
  await press("^Copy card$");
  await page.waitFor(() => window.__clip.texts.length === 1, { what: "the card as text" });
  const copied = await page.evaluate(() => window.__clip.texts[0]);
  const lines = copied.split("\n");
  assert.match(lines[0], /^KERF performance - This session \(\d{4}-\d{2}-\d{2} UTC\)$/);
  assert.equal(lines[1], "DEMO MARKET · Paper · simulated");
  assert.equal(lines[2], `Net P&L ${analyticsMoney(answer.metrics.net_usd)}`);
  assert.ok(lines.includes(`Fills ${answer.metrics.fills}`));
  assert.ok(lines.some((line) => line.startsWith("Max drawdown ")));
  assert.match(lines[lines.length - 2], /^Generated \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  assert.equal(lines[lines.length - 1], "Simulated fills on a made-up market. Not exchange results.");
  assert.ok(await page.evaluate(() => /copied as text/.test(document.body.innerText)));
  // neither works (a window that keeps the clipboard closed): the desk's dialog has the card's numbers, selected, to copy by hand (M-8)
  await page.evaluate(() => {
    window.__clip.fail = true;
    document.execCommand = () => false;
  });
  await press("^Copy card$");
  await page.waitFor(() => document.querySelector("[data-copy-by-hand]") !== null, { what: "the dialog Copy by hand" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-copy-by-hand-why]").innerText.trim()), "The card's text was not copied: this window does not let KERF write to the clipboard.");
  const byHand = await page.evaluate(() => {
    const field = document.querySelector("[data-copy-by-hand-text]");
    return { text: field.value, selected: field.selectionStart === 0 && field.selectionEnd === field.value.length };
  });
  assert.equal(byHand.text, copied, "the same numbers as the copy as text");
  assert.equal(byHand.selected, true);
  await page.click(() => document.querySelector("[data-copy-by-hand-done]"));
  await page.waitFor(() => document.querySelector("[data-copy-by-hand]") === null, { what: "the dialog closed" });
  assert.deepEqual(page.errors, []);
});

test("analytics: the larger window shows the same numbers, closes on Escape and on its button", { skip }, async () => {
  await openDesk({ width: 1536, height: 864 });
  await trade();
  await openAnalytics();
  const dock = await page.evaluate(() => document.querySelector("[data-analytics-view=dock] [data-metric=net]").lastElementChild.textContent);
  await press("^Expand$");
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"]') !== null);
  await page.waitFor(() => document.querySelector('[role="dialog"] [data-metric="net"]') !== null);
  const full = await page.evaluate(() => ({ net: document.querySelector('[role="dialog"] [data-metric=net]').lastElementChild.textContent, metrics: document.querySelectorAll('[role="dialog"] [data-metric]').length, calendar: document.querySelectorAll('[role="dialog"] [data-day]').length, curve: document.querySelector('[role="dialog"] [data-analytics-curve] svg') !== null }));
  assert.equal(full.net, dock);
  assert.deepEqual([full.metrics, full.calendar, full.curve], [21, 42, true]);
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"]') === null, { what: "the window to close on Escape" });
  await press("^Expand$");
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"]') !== null);
  await press("^Close$", '[role="dialog"]');
  await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"]') === null, { what: "the window to close" });
  assert.deepEqual(page.errors, []);
});

// alerts

test("alerts: a level is set from the form with what the core takes, listed waiting, and removed", { skip }, async () => {
  await openDesk();
  await openAlerts();
  assert.match(await text(), /No price alerts/);
  const price = (await page.evaluate(() => window.__KERF_SANDBOX__.desk().state().selected.ctx.mark)) * 1.2;
  // the market starts as the selected one
  assert.equal(await page.evaluate(() => document.querySelector('[aria-label="Alert market"]').value), "HYPE");
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("[data-alert-form] button")].find((b) => /set alert/i.test(b.textContent)).getAttribute("aria-disabled")), "true");
  // no price yet: the button says why
  await press("^Set alert$");
  await page.waitFor(() => /enter a price above zero/.test(document.querySelector("[data-alert-form]").innerText), { what: "the reason" });
  await typeInto(() => document.querySelector('[data-alert-form] input[placeholder="Price"]'), price.toFixed(2));
  await press("^Set alert$");
  await page.waitFor(() => document.querySelector("[data-alert-id]") !== null, { what: "the alert in the list" });
  let sent = (await requests("/api/alerts")).filter((r) => r.method === "POST");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { coin: "HYPE", px: Number(price.toFixed(2)) });
  assert.equal(sent[0].ok, true);
  let rows = await page.evaluate(() => [...document.querySelectorAll("[data-alert-id]")].map((row) => ({ id: row.dataset.alertId, state: row.dataset.alertState, text: row.innerText.replace(/\s+/g, " ") })));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "waiting");
  assert.match(rows[0].text, /^waiting HYPE ▲ [\d.,]+ \+\d+\.\d+% /i);
  assert.equal(await page.evaluate(() => document.querySelector('[role="tablist"]:not([aria-label]) [aria-selected="true"]').textContent.replace(/\s+/g, " ").trim()), "Alerts 1");
  // the price and the note are cleared for the next one; the market and the direction stay
  assert.equal(await page.evaluate(() => document.querySelector('[data-alert-form] input[placeholder="Price"]').value), "");
  // a second one, downward, with a note and another market (named as the desk names it)
  await typeInto(() => document.querySelector('[aria-label="Alert market"]'), "eth");
  await typeInto(() => document.querySelector('[data-alert-form] input[placeholder="Price"]'), "1500");
  await press("^Down$", "[data-alert-form]");
  await typeInto(() => document.querySelector('[aria-label="Alert note"]'), "  support  ");
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await press("^Set alert$");
  await page.waitFor(() => document.querySelectorAll("[data-alert-id]").length === 2, { what: "the second alert" });
  sent = (await requests("/api/alerts")).filter((r) => r.method === "POST");
  assert.deepEqual(sent[1].body, { coin: "ETH", px: 1500, way: "down", note: "support" });
  rows = await page.evaluate(() => [...document.querySelectorAll("[data-alert-id]")].map((row) => row.innerText.replace(/\s+/g, " ")));
  // the newest waiting alert is on top
  assert.match(rows[0], /^waiting ETH ▼ 1,500(\.0+)? .* support /i);
  // a name that is no market is said in the field, the form is not sent
  await typeInto(() => document.querySelector('[aria-label="Alert market"]'), "NOPE");
  await sleep(450);
  await press("^Set alert$");
  await page.waitFor(() => /no market called "NOPE"/.test(document.querySelector("[data-alert-form]").innerText), { what: "the unknown market" });
  assert.equal((await requests("/api/alerts")).filter((r) => r.method === "POST").length, 2);
  // remove: by id, and the list follows the core
  const id = Number(await page.evaluate(() => document.querySelector("[data-alert-id]").dataset.alertId));
  await press("^remove$", "[data-alert-id]");
  await page.waitFor(() => document.querySelectorAll("[data-alert-id]").length === 1, { what: "the alert to go" });
  const removed = (await requests("/api/alerts/remove"))[0];
  assert.deepEqual(removed.body, { id });
  assert.equal(removed.ok, true);
  assert.deepEqual(page.errors, []);
});

test("alerts: the core's refusal is shown as it is, and nothing is listed", { skip }, async () => {
  await openDesk();
  await openAlerts();
  const message = "the price (64.1) is already at or above 60: the alert would fire at once";
  await page.evaluate((m) => {
    const desk = window.__KERF_SANDBOX__.desk();
    const original = desk.request.bind(desk);
    desk.request = (method, url, body) => (method === "POST" && url === "/api/alerts" ? { status: 400, body: { ok: false, error: m } } : original(method, url, body));
  }, message);
  await typeInto(() => document.querySelector('[data-alert-form] input[placeholder="Price"]'), "60");
  await press("^Up$", "[data-alert-form]");
  await press("^Set alert$");
  await page.waitFor(() => document.querySelector("[data-alert-form] [data-error-line]") !== null, { what: "the refusal" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-alert-form] [data-error-line]").textContent), message);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-alert-id]").length), 0);
  const sent = (await requests("/api/alerts")).filter((r) => r.method === "POST");
  assert.deepEqual(sent[0].body, { coin: "HYPE", px: 60, way: "up" });
  assert.equal(sent[0].ok, false);
  // the price field keeps what was typed, so it can be corrected
  assert.equal(await page.evaluate(() => document.querySelector('[data-alert-form] input[placeholder="Price"]').value), "60");
  assert.deepEqual(page.errors, []);
});

test("alerts: fired ones are listed after the waiting ones, with the price they fired at, and can be removed", { skip }, async () => {
  const now = Date.now();
  await openDesk({
    inject: {
      price_alerts: [
        { id: 11, coin: "BTC", px: 98_000, way: "up", note: "breakout", created_ms: now - 5 * HOUR, fired_ms: now - 2 * HOUR, fired_px: 98_004 },
        { id: 12, coin: "ETH", px: 1.5, way: "down", note: "", created_ms: now - HOUR, fired_ms: null, fired_px: null },
        { id: 13, coin: "@107", px: 70, way: "up", note: "spot pair", created_ms: now - 30 * 60_000, fired_ms: null, fired_px: null },
      ],
    },
  });
  await openAlerts();
  const rows = await page.evaluate(() => [...document.querySelectorAll("[data-alert-id]")].map((row) => ({ id: row.dataset.alertId, state: row.dataset.alertState, text: row.innerText.replace(/\s+/g, " ") })));
  assert.deepEqual(
    rows.map((r) => [r.id, r.state]),
    [["13", "waiting"], ["12", "waiting"], ["11", "fired"]],
  );
  assert.match(rows[0].text, /^waiting HYPE\/USDC ▲ 70\.000 /i, "a spot pair by its name");
  assert.match(rows[0].text, / spot pair /);
  assert.match(rows[2].text, /^fired BTC ▲ 98,000 at 98,004 breakout /i);
  assert.equal(await page.evaluate(() => document.querySelector('[data-alert-id="11"]').className.includes("bg-amber")), true, "a fired alert stands out");
  assert.equal(await page.evaluate(() => document.querySelector('[role="tablist"]:not([aria-label]) [aria-selected="true"]').textContent.replace(/\s+/g, " ").trim()), "Alerts 2", "the tab counts the waiting ones");
  await press("^remove$", '[data-alert-id="11"]');
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/alerts/remove"), { what: "the request" });
  assert.deepEqual((await requests("/api/alerts/remove"))[0].body, { id: 11 });
  assert.deepEqual(page.errors, []);
});

// the header and the order book card

test("header: REF PRICES appears only when the desk was started with it, in full on a wide header and short on a narrow one", { skip }, async () => {
  await openDesk();
  assert.equal(await page.evaluate(() => document.querySelector("[data-ref-feeds]") === null), true, "nothing without the option");
  assert.equal(await page.evaluate(() => document.querySelector("[data-ref-quotes]") === null), true, "no quotes without the option");
  const reference = { allowed: true, coin: "HYPE", note: "read-only public market data: no key, no order", error: null, quotes: [{ venue: "Binance", symbol: "HYPEUSDT", bid: 64.1, ask: 64.12, mid: 64.11, basis_bps: -0.4, age_ms: 120, stale: false }] };
  const hello = { reference_feeds: true, reference_hosts: ["stream.binance.com", "ws-feed.exchange.coinbase.com"] };
  for (const [width, height, wanted] of [
    [1920, 1080, "Ref prices on (read-only)"],
    // narrow: the short form; a bar with one more chip in it takes its first level (the words of the chips are short) and says REF ON
    [1280, 720, ["Ref prices on", "Ref on"]],
  ]) {
    await openDesk({ width, height, inject: { hello, reference } });
    const badge = await page.evaluate(() => {
      const el = document.querySelector("[data-ref-feeds]");
      return el ? { text: el.innerText.replace(/\s+/g, " ").trim(), title: el.title, label: el.getAttribute("aria-label"), visible: el.offsetParent !== null } : null;
    });
    assert.ok(badge, `${width}: no badge`);
    assert.equal(badge.visible, true);
    assert.ok([wanted].flat().includes(badge.text), `${width}: ${badge.text}`);
    assert.equal(badge.label, "Ref prices on (read-only)");
    assert.match(badge.title, /Binance and Coinbase public market data, no key, no order/);
    assert.match(badge.title, /Hyperliquid allow-list is unchanged/);
    assert.deepEqual(await defects(`${width}x${height}`), []);
  }
  // the state alone says it too (a core whose hello predates the field)
  await openDesk({ inject: { reference } });
  assert.equal(await page.evaluate(() => document.querySelector("[data-ref-feeds]") !== null), true);
  // not allowed in the state: gone again
  await inject({ reference: { allowed: false } });
  assert.equal(await page.evaluate(() => document.querySelector("[data-ref-feeds]") === null), true);
  assert.deepEqual(page.errors, []);
});

test("order book card: the reference quotes of the selected market, a stale or missing one greyed", { skip }, async () => {
  await openDesk({
    inject: {
      reference: {
        allowed: true,
        coin: "HYPE",
        note: "read-only public market data: no key, no order",
        error: "Coinbase feed: connection reset",
        quotes: [
          { venue: "Binance", symbol: "HYPEUSDT", bid: 64.1, ask: 64.12, mid: 64.11, basis_bps: -0.44, age_ms: 120, stale: false },
          { venue: "Coinbase", symbol: "HYPE-USD", bid: 64.2, ask: 64.22, mid: 64.21, basis_bps: -1.9, age_ms: 14_000, stale: true },
        ],
      },
    },
  });
  const quotes = await page.evaluate(() => ({
    heading: document.querySelector("[data-ref-quotes]").innerText.replace(/\s+/g, " ").trim(),
    rows: [...document.querySelectorAll("[data-ref-quote]")].map((row) => ({ venue: row.dataset.refQuote, stale: row.dataset.stale, text: row.innerText.replace(/\s+/g, " ").trim(), title: row.title, opacity: getComputedStyle(row).opacity })),
    inCard: document.querySelector("[data-ref-quotes]").closest(".panel").querySelector(".panel-title").textContent,
  }));
  assert.equal(quotes.inCard, "HYPE");
  assert.deepEqual(
    quotes.rows.map((r) => [r.venue, r.stale, r.text]),
    [
      ["Binance", "0", "Binance HYPEUSDT 64.110 -0.4 bps"],
      ["Coinbase", "1", "Coinbase HYPE-USD 64.210 -1.9 bps"],
    ],
  );
  assert.equal(quotes.rows[0].opacity, "1");
  assert.ok(Number(quotes.rows[1].opacity) < 1, "a stale quote is greyed");
  assert.match(quotes.rows[0].title, /Binance HYPEUSDT: bid 64\.1 · ask 64\.12 · mid 64\.11/);
  assert.match(quotes.rows[1].title, /Stale: the last quote is 14s old/);
  assert.match(quotes.heading, /^Reference HL vs Ref \(bps\) /i);
  assert.match(quotes.heading, /Coinbase feed: connection reset$/);
  // a venue that does not list the market, and one that refuses the region
  await inject({
    reference: {
      allowed: true,
      coin: "HYPE",
      note: "",
      error: null,
      quotes: [
        { venue: "Binance", symbol: "HYPEUSDT", bid: null, ask: null, mid: null, basis_bps: null, age_ms: null, stale: true, state: "absent", reason: "no quote for 20 s: HYPEUSDT is not listed on Binance", host: null },
        { venue: "Coinbase", symbol: "HYPE-USD", bid: null, ask: null, mid: null, basis_bps: null, age_ms: null, stale: true, state: "blocked", reason: "ws-feed.exchange.coinbase.com answered HTTP 451: not available from this region", host: null },
      ],
    },
  });
  const states = await page.evaluate(() => [...document.querySelectorAll("[data-ref-quote]")].map((row) => [row.innerText.replace(/\s+/g, " ").trim(), row.title]));
  assert.equal(states[0][0], "Binance HYPEUSDT — not listed");
  assert.match(states[0][1], /HYPEUSDT is not listed on Binance/);
  assert.equal(states[1][0], "Coinbase HYPE-USD — region blocked");
  assert.match(states[1][1], /HTTP 451/);
  // a market with no venue symbol
  await inject({ reference: { allowed: true, coin: "xyz:NVDA", note: "", error: null, none_reason: "a HIP-3 market: no counterpart on Binance or Coinbase", quotes: [] } });
  assert.match(await page.evaluate(() => document.querySelector("[data-ref-quotes]").innerText), /no reference market for xyz:NVDA \(a HIP-3 market: no counterpart on Binance or Coinbase\)/);
  for (const [width, height] of VIEWPORTS) {
    await page.viewport(width, height);
    await frames();
    assert.deepEqual(await defects(`${width}x${height}`), []);
  }
  assert.deepEqual(page.errors, []);
});

test("header: the recorder is a row of Desk Health with the ring and comes into the bar as a chip for dropped records, an error and a full ring; no chip while it is fine or off", { skip }, async () => {
  const rec = (extra = {}) => ({ on: true, dir: "C:\\Users\\me\\.kerf\\recording\\mainnet", written: 48_211, dropped: 0, bytes: 12.3 * 1048576, ring_bytes: 64 * 1048576, segments: 4, first_ms: Date.now() - 3 * HOUR, error: null, ...extra });
  const chip = () =>
    page.evaluate(() => {
      const el = document.querySelector("header [data-recording]");
      return el ? { text: el.querySelector(".fit-long-1").textContent.replace(/\s+/g, " ").trim(), tone: el.dataset.tone, title: el.title, visible: el.offsetParent !== null, red: el.className.includes("text-ask"), amber: el.className.includes("text-amber") } : null;
    });
  // the row of Desk Health: opened to be read, closed again
  const row = async () => {
    await page.click(() => document.querySelector("[data-desk-health]"));
    await page.waitFor(() => document.querySelector('[data-health-row="rec"]') !== null, { what: "Desk Health" });
    const facts = await page.evaluate(() => {
      const el = document.querySelector('[data-health-row="rec"]');
      return { value: el.querySelector("[data-health-value]").textContent.trim(), title: el.title };
    });
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]') === null, { what: "Desk Health closed" });
    return facts;
  };
  // wide: the recorder is fine: a row, no chip
  await openDesk({ width: 1920, height: 1080, inject: { recording: rec() } });
  assert.equal(await chip(), null, "a recorder that works is no chip of the bar");
  let r = await row();
  assert.equal(r.value, "12.3/64 MiB");
  assert.match(r.title, /^Recording the followed markets since \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n48,211 records written · 0 dropped · 4 segments\n12\.3 of 64 MiB used/);
  assert.match(r.title, /Folder: C:\\Users\\me\\\.kerf\\recording\\mainnet$/);
  // dropped records: the chip, amber
  await inject({ recording: rec({ dropped: 7, bytes: 20.5 * 1048576 }) });
  let c = await chip();
  assert.deepEqual([c.text, c.tone, c.amber], ["Rec 20.5/64 MiB", "warn", true]);
  assert.match(c.title, /7 dropped/);
  // the ring is full: that is how a recording of a fixed size works, so the chip is neutral and says how much history the ring keeps (v1.2.3)
  await inject({ recording: rec({ bytes: 63.5 * 1048576 }) });
  c = await chip();
  assert.deepEqual([c.text, c.tone, c.amber], ["Rec 3 h", "ok", false]);
  assert.match(c.title, /^The recording is full, as designed/);
  await inject({ recording: rec({ error: "disk full" }) });
  c = await chip();
  assert.deepEqual([c.tone, c.red], ["error", true]);
  assert.match(c.title, /Error: disk full/);
  await inject({ recording: rec({ on: false, error: "the market data recording is off: access denied" }) });
  c = await chip();
  assert.equal(c.text, "Rec off");
  assert.equal(c.tone, "error");
  await inject({ recording: rec({ on: false }) });
  assert.equal(await chip(), null, "off without an error: no chip");
  assert.equal((await row()).value, "Off");
  // narrow: a quiet recorder is still no chip, one that dropped records is
  await openDesk({ width: 1280, height: 720, inject: { recording: rec() } });
  assert.equal(await chip(), null, "a quiet recorder has no chip on a narrow bar either");
  await inject({ recording: rec({ dropped: 3 }) });
  c = await chip();
  assert.deepEqual([c.visible, c.tone], [true, "warn"]);
  assert.deepEqual(await defects("1280x720"), []);
  assert.deepEqual(page.errors, []);
});

test("setup: the reference hosts and the ones connected so far are a row of their own, apart from the Hyperliquid hosts", { skip }, async () => {
  await openDesk({ inject: {} });
  await press("^Setup$");
  // the network lock is on the Feeds & MCP tab of Setup, in All settings (Setup opens on Basic since v1.3)
  await press("^All settings$", "[data-setup]");
  await page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
  // the row is in All settings since v1.3.1
  await page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await page.waitFor(() => /connections\s+✓ self-check ok/i.test(document.body.innerText), { what: "Setup" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-reference-hosts]") === null), true, "no row without the option");
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  const hosts = ["stream.binance.com", "ws-feed.exchange.coinbase.com"];
  await openDesk({ inject: { hello: { reference_feeds: true, reference_hosts: hosts }, reference_contacted: ["stream.binance.com"] } });
  await press("^Setup$");
  await press("^All settings$", "[data-setup]");
  await page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
  // the row is in All settings since v1.3.1
  await page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await page.waitFor(() => document.querySelector("[data-reference-hosts]") !== null, { what: "the reference row" });
  // the proof is the Technical details of the network lock row: unfolded to be read
  await page.click(() => document.querySelector('[data-setup-control="zero-trust"] [data-details-toggle]'));
  await page.waitFor(() => document.querySelector("[data-reference-hosts]").offsetParent !== null, { what: "the Technical details" });
  let proof = await page.evaluate(() => ({ row: document.querySelector("[data-reference-hosts]").innerText.replace(/\s+/g, " ").trim(), all: document.querySelector('[data-setup-control="zero-trust"]').innerText.replace(/\s+/g, " ") }));
  assert.equal(proof.row, "Reference feeds · read-only · allowed: stream.binance.com, ws-feed.exchange.coinbase.com · connected so far: stream.binance.com");
  assert.match(proof.all, /Connections ✓ Self-check OK/i);
  assert.match(proof.all, /Direct connection to Hyperliquid \(api\.hyperliquid\*\.xyz\)/);
  assert.match(proof.all, /Connected so far: none · your main key is never asked for/, "the Hyperliquid row is its own");
  // a reference host outside its list fails the check, in the row and in the verdict
  await inject({ reference_contacted: ["stream.binance.com", "tracker.example.com"] });
  proof = await page.evaluate(() => ({ row: document.querySelector("[data-reference-hosts]").innerText.replace(/\s+/g, " ").trim(), all: document.querySelector('[data-setup-control="zero-trust"]').innerText.replace(/\s+/g, " ") }));
  assert.match(proof.row, /unexpected: tracker\.example\.com$/);
  assert.match(proof.all, /Connections × Self-check failed/i);
  assert.deepEqual(page.errors, []);
});
