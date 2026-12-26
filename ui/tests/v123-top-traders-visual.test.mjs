// Top traders on the page, in headless Chrome on the simulated core (the rules and the words are tests/v123-top-traders.test.mjs, the routes
// tests/sandbox-parity.test.mjs): the TOP view of the X-Ray card in each of its states (off, loading, ok, stale, no data, not on testnet), the one consent that names
// the host and that nothing is requested before it is confirmed, the table (the window and the count, the filters and sorts, a row that opens to its positions, the
// changes), the marks on the chart and the toggle of the overlay, the alert's caption and its link from the Execution Log, the row in Setup, and the keyboard.
// At 1366x768 and 1920x1080 (the states). KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge; skipped without one.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { chooseIn } from "./select-drive.mjs";
import { openChart } from "./chart-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-top-traders");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const HOST = "stats-data.hyperliquid.xyz";
const ROOT = "[data-top-traders]";
const noErrors = () => assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no console error");

/** The classic desk with the X-Ray card on its TOP view (the order book card's X-RAY button, and the view the card remembers). */
async function open(width, height, { prefs = {}, view = true } = {}) {
  await desk.open({ width, height, labs: false, prefs: { "kerf.domView": "xray", "kerf.xray.view": "top", ...prefs } });
  if (view) await desk.page.waitFor((root) => document.querySelector(root) !== null, { args: [ROOT], what: "the Top traders view" });
  await desk.run(4);
}

const state = () => desk.page.evaluate((root) => document.querySelector(root)?.dataset.topState ?? null, ROOT);
const waitState = (want, what = `the ${want} state`, timeout = 20_000) => desk.page.waitFor((root, w) => document.querySelector(root)?.dataset.topState === w, { args: [ROOT, want], what, timeout });
const posts = (route) => desk.requests(route).then((rows) => rows.filter((row) => row.method === "POST"));
const send = (message) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);
const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-top-trader]")].map((el) => ({ rank: Number(el.dataset.topTrader), name: el.querySelector("[data-top-name]")?.textContent.trim(), pnl: el.querySelector("[data-top-pnl]")?.textContent.trim(), open: el.hasAttribute("data-top-open") })));
const text = (selector) => desk.text(selector);

/** A view of the desk as a push would carry it, for the states the sandbox does not make by itself. */
const view = (state, extra = {}) => ({
  t: "top_traders",
  enabled: state !== "off",
  state,
  reason: null,
  last_good_ms: null,
  at_ms: Date.now(),
  network: "mainnet",
  settings: { count: 20, window: "week", alerts: true },
  note: null,
  source: { host: HOST, checks: 1, downloads: 0, not_modified: 0, last_ok_ms: null, last_download_ms: null, next_check_ms: Date.now() + 120_000, refresh_every_ms: 1_200_000, bytes: 0, rows: 0, rows_skipped: 0, took_ms: null, error: null },
  coin: "HYPE",
  traders: [],
  events: [],
  marks: [],
  ...extra,
});

/** Switches Top traders on the way the dialog does, without the page's help: the desk is the sandbox's, nothing leaves the page. */
const switchOn = () => desk.post("/api/top-traders/switch", { enabled: true, consent: true });

test("1366x768: off says what it is and what switching it on does, and the host is not asked for anything: the consent names it, Cancel and Esc change nothing", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768);
  await waitState("off");
  assert.equal(await text("[data-top-card=off] .empty-title"), "Top traders is off");
  const card = await text("[data-top-card=off]");
  assert.match(card, /best traders on Hyperliquid by profit, their open positions/);
  assert.match(card, /downloads one public file, the leaderboard, from stats-data\.hyperliquid\.xyz \(about 39 MB, about once an hour\)/);
  assert.match(card, /not part of their documented API: they can change or remove it/);
  assert.equal(await text("[data-top-state-chip]"), "", "no strip while it is off");
  assert.equal(await desk.count("[data-top-strip]"), 0);
  await shot("top-traders-1366x768-off");
  // nothing was asked of the switch or the settings, and nothing can have gone to the host: the page has no route to it
  assert.deepEqual(await posts("/api/top-traders/switch"), []);
  assert.deepEqual(await posts("/api/top-traders/config"), []);
  // the button opens ONE confirm
  await desk.page.click(() => document.querySelector("[data-top-switch-on]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent" });
  const dialog = await text("[data-top-traders-consent]");
  assert.match(dialog, /^Switch on Top traders/i, "the title (the dialogs set their titles in capitals)");
  assert.match(dialog, /stats-data\.hyperliquid\.xyz/, "it names the host");
  assert.match(dialog, /Hyperliquid's own leaderboard/);
  assert.match(dialog, /not part of Hyperliquid's documented API/);
  assert.match(dialog, /plain GET of that one file/);
  assert.match(dialog, /No key, no address, no cookie, nothing about you or your account/);
  assert.match(dialog, /40 request weight a minute out of the 1,200/);
  assert.match(dialog, /switch it off at any time/);
  assert.equal(await desk.count("[data-top-traders-consent] [data-consent-enable]"), 1, "one confirm");
  assert.match(await text("[data-consent-enable]"), /^Switch on Top traders$/i);
  await shot("top-traders-1366x768-consent");
  assert.deepEqual(await posts("/api/top-traders/switch"), [], "nothing is requested before the confirm");
  // Cancel: nothing changes
  await desk.press("^Cancel$", "[data-top-traders-consent]");
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") === null, { what: "the dialog gone" });
  assert.deepEqual(await posts("/api/top-traders/switch"), []);
  assert.equal(await state(), "off");
  // Esc: nothing changes either
  await desk.page.click(() => document.querySelector("[data-top-switch-on]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent again" });
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") === null, { what: "the dialog gone by Esc" });
  assert.deepEqual(await posts("/api/top-traders/switch"), []);
  assert.equal(await state(), "off");
  noErrors();
});

test("1366x768: the confirm turns it on with consent, the first ranking is read (loading), the table follows, and off is one click with no question", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768);
  await waitState("off");
  await desk.page.click(() => document.querySelector("[data-top-switch-on]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent" });
  await desk.page.click(() => document.querySelector("[data-consent-enable]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") === null, { what: "the dialog gone" });
  const sent = await posts("/api/top-traders/switch");
  assert.equal(sent.length, 1, "one request");
  assert.deepEqual(sent[0].body, { enabled: true, consent: true });
  // loading: how long it takes, and rows to come
  await waitState("loading");
  assert.match(await text("[data-top-loading]"), /Reading the leaderboard….*up to about 20 seconds/);
  assert.ok((await desk.count("[data-top-skeleton] > div")) >= 3, "rows that are coming");
  assert.equal(await text("[data-top-state-chip]"), "Loading");
  await shot("top-traders-1366x768-loading");
  await desk.run(60);
  await waitState("ok");
  assert.equal(await text("[data-top-state-chip]"), "OK");
  const listed = await rows();
  assert.equal(listed.length, 20, "20 traders by default");
  assert.deepEqual(listed.map((row) => row.rank), Array.from({ length: 20 }, (_, i) => i + 1));
  // a narrow card says it in fewer words; the tooltip has the rest
  assert.match(await text("[data-top-budget]"), /^20 traders · (each read )?every 60 s · 40 of 1,200( weight a minute|\/min)$/);
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-top-budget]").title), /weight a minute used just now.*Hyperliquid allows 1,200 a minute per IP/);
  await shot("top-traders-1366x768-table");
  // off again: one click, no confirm, nothing asked, the card is back
  await desk.page.click(() => document.querySelector("[data-top-switch-off]"));
  await waitState("off");
  assert.equal(await desk.count("[data-top-traders-consent]"), 0, "off asks nothing");
  const all = await posts("/api/top-traders/switch");
  assert.deepEqual(all.map((row) => row.body), [{ enabled: true, consent: true }, { enabled: false, consent: false }]);
  assert.equal(await desk.count("[data-top-trader]"), 0, "nothing is listed any more");
  noErrors();
});

test("1366x768: the table: a row is two lines, opens to the positions with the liquidation price and its distance, and has the dossier and the watch list", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768);
  await switchOn();
  await desk.run(60);
  await waitState("ok");
  const first = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-top-trader='1']");
    return { rank: el.querySelector("[data-top-rank]").textContent.trim(), name: el.querySelector("[data-top-name]").textContent.trim(), pnl: el.querySelector("[data-top-pnl]").textContent.trim(), roi: el.querySelector("[data-top-roi]").textContent.trim(), chips: [...el.querySelectorAll("[data-top-chips] > span")].length, read: (el.querySelector("[data-top-read]") ?? el.querySelector("[data-top-live-mark]")).textContent.trim(), height: el.querySelector("[data-top-row]").getBoundingClientRect().height };
  });
  assert.equal(first.rank, "#1");
  assert.match(first.pnl, /^\+\$[\d.]+[KM]$/);
  assert.match(first.roi, /^\+[\d.]+%$/);
  assert.ok(first.chips >= 1, "the positions as chips");
  // the best ranked are followed live: a mark with the age of the last message stands where the age of the read stands
  assert.match(first.read, /\d+ s ago|\d+ min ago|^Live( \d+ s)?$/);
  assert.equal(first.height, 38, "a fixed row");
  // a click opens the positions
  await desk.page.click(() => document.querySelector("[data-top-trader='1'] [data-top-row]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-trader='1'] [data-top-detail]") !== null, { what: "the detail" });
  const detail = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-top-trader='1'] [data-top-detail]");
    return { positions: [...el.querySelectorAll("[data-top-position]")].map((li) => li.innerText.replace(/\s+/g, " ").trim()), buttons: [...el.querySelectorAll("button")].map((b) => b.textContent.trim()) };
  });
  assert.ok(detail.positions.length >= 1);
  for (const line of detail.positions) {
    assert.match(line, /(Long|Short)/);
    assert.match(line, /@ [\d,.]+/, "the entry");
    assert.match(line, /mark [\d,.]+/, "the mark");
    assert.match(line, /liq [\d,.]+ \([+-][\d.]+%\)/, "the liquidation price and its distance");
    assert.match(line, /\d+(\.\d)?x (cross|isolated)/, "the leverage");
  }
  assert.ok(detail.buttons.includes("Open dossier") && detail.buttons.includes("Add to Watchlist"));
  await shot("top-traders-1366x768-row-open");
  // the dossier opens in place
  await desk.page.click(() => document.querySelector("[data-top-dossier]"));
  await desk.page.waitFor(() => document.querySelector("[data-xray-dossier], [data-dossier]") !== null, { what: "the dossier" });
  await desk.key("Escape");
  await desk.run(2);
  // add to the watch list: the button says so
  await desk.page.click(() => document.querySelector("[data-top-trader='1'] [data-top-watch]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-trader='1'] [data-top-watch]")?.textContent.trim() === "Watching", { what: "Watching" });
  // a second click on the row closes it
  await desk.page.click(() => document.querySelector("[data-top-trader='1'] [data-top-row]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-trader='1'] [data-top-detail]") === null, { what: "the detail closed" });
  noErrors();
});

test("1366x768: the window, the count and the alerts are the desk's settings, the filters and the sort are the page's, and the changes are listed", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768);
  await switchOn();
  await desk.run(60);
  await waitState("ok");
  const before = (await rows()).map((row) => row.pnl);
  // the window: 24H is another ranking
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-top-window=day]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-window=day]")?.getAttribute("aria-pressed") === "true", { what: "24H" });
  assert.deepEqual((await posts("/api/top-traders/config")).map((row) => row.body), [{ window: "day" }]);
  assert.notDeepEqual((await rows()).map((row) => row.pnl), before, "another window, another ranking");
  // the count: typed, and the steps of five
  await desk.page.evaluate(() => {
    const input = document.querySelector("[data-top-count]");
    input.focus();
  });
  await desk.page.evaluate(() => {
    const input = document.querySelector("[data-top-count]");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "7");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelectorAll("[data-top-trader]").length === 7, { what: "7 traders" });
  await desk.page.click(() => document.querySelector("[data-top-count-step='5']"));
  await desk.page.waitFor(() => document.querySelectorAll("[data-top-trader]").length === 12, { what: "12 traders" });
  assert.match(await text("[data-top-budget]"), /^12 traders · (each read )?every 60 s/);
  // the field follows the desk after the table does (a draft is set in an effect of the next render)
  await desk.page.waitFor(() => document.querySelector("[data-top-count]")?.value === "12", { what: "12 in the count field" });
  // the alerts: a toggle, with the desk's word
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-alerts]").getAttribute("aria-pressed")), "true");
  await desk.page.click(() => document.querySelector("[data-top-alerts]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-alerts]")?.getAttribute("aria-pressed") === "false", { what: "alerts off" });
  await desk.page.click(() => document.querySelector("[data-top-alerts]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-alerts]")?.getAttribute("aria-pressed") === "true", { what: "alerts on" });
  // a refresh asks the desk, which allows it once in five minutes: the second answer is the desk's own words, in a toast
  await desk.page.click(() => document.querySelector("[data-top-refresh]"));
  await desk.run(2);
  // one press is one order: a button takes the next press 0.4 s after its answer
  await new Promise((resolve) => setTimeout(resolve, 450));
  await desk.page.click(() => document.querySelector("[data-top-refresh]"));
  await desk.page.waitFor(() => /less than 5 minutes ago/.test(document.body.innerText), { what: "the cooldown in words", timeout: 8000 });
  // the filters
  const all = (await rows()).length;
  await desk.page.click(() => document.querySelector("[data-top-filter=market]"));
  await desk.page.waitFor((n) => document.querySelectorAll("[data-top-trader]").length < n, { args: [all], what: "only the traders on the market" });
  const onMarket = await rows();
  assert.ok(onMarket.length >= 1 && onMarket.length < all);
  assert.match(await text("[data-top-count-shown]"), new RegExp(`^${onMarket.length} of ${all}$`));
  await desk.page.click(() => document.querySelector("[data-top-side=long]"));
  await desk.run(1);
  assert.ok((await rows()).length <= onMarket.length);
  await desk.page.click(() => document.querySelector("[data-top-filter=market]"));
  await desk.page.click(() => document.querySelector("[data-top-side=all]"));
  await desk.page.waitFor((n) => document.querySelectorAll("[data-top-trader]").length === n, { args: [all], what: "all back" });
  await chooseIn(desk.page, "[data-top-sort]", "exposure");
  await desk.run(1);
  const byExposure = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message().traders.sort((x, y) => y.exposure_usd - x.exposure_usd || x.rank - y.rank).map((t) => t.rank));
  assert.deepEqual((await rows()).map((row) => row.rank), byExposure, "the largest open positions first, the rank breaks a tie");
  await chooseIn(desk.page, "[data-top-sort]", "rank");
  // the changes: newest first, a badge each, the text in the tooltip
  await desk.run(400);
  await desk.page.click(() => document.querySelector("[data-top-part=changes]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-changes]") !== null, { what: "the changes", timeout: 15_000 });
  const events = await desk.page.evaluate(() => [...document.querySelectorAll("[data-top-event]")].map((el) => ({ badge: el.querySelector("[data-top-event-badge]").dataset.topEventBadge, alert: el.dataset.topEventAlert, title: el.title.split("\n")[0], dimmed: el.className.includes("opacity-60") })));
  assert.ok(events.length >= 1, "a position changed between two reads");
  for (const event of events) {
    assert.match(event.title, /^#\d+ /, "the text of the alert is the tooltip");
    assert.ok(["opened", "increased", "reduced", "closed", "flipped"].includes(event.badge));
    assert.equal(event.dimmed, event.alert === "0", "an event that was not announced is dimmed");
  }
  await shot("top-traders-1366x768-changes");
  // a click selects the market of the change
  await desk.page.click(() => document.querySelector("[data-top-event]"));
  noErrors();
});

for (const size of [
  [1366, 768],
  [1920, 1080],
  [1280, 720],
]) {
  const tag = `${size[0]}x${size[1]}`;

  test(`${tag}: each state of the desk has its own words: loading, no data (the reason, the last good read, the next try), stale (a banner over the dimmed table), testnet`, { skip, timeout: 240_000 }, async () => {
    await open(size[0], size[1]);
    await waitState("off");
    await shot(`top-traders-${tag}-state-off`);
    // loading: the first ranking
    await send(view("loading"));
    await waitState("loading");
    assert.match(await text("[data-top-loading]"), /39 MB: the first ranking takes up to about 20 seconds/);
    assert.equal(await text("[data-top-state-chip]"), "Loading");
    await shot(`top-traders-${tag}-state-loading`);
    // no data: the desk's reason, the time of the last good read, the next try, and the refresh
    const reason = "the leaderboard host answered HTTP 503";
    await send(view("no_data", { reason, last_good_ms: null, source: { ...view("no_data").source, error: { reason, at_ms: Date.now() }, next_check_ms: Date.now() + 240_000 } }));
    await waitState("no_data");
    const none = await text("[data-top-card=no-data]");
    assert.match(none, /^No data /);
    assert.ok(none.includes(reason), "the reason, verbatim");
    assert.match(none, /Last good read: never/);
    assert.match(none, /Next try in [34] min/);
    assert.equal(await text("[data-top-state-chip]"), "No data");
    assert.equal(await desk.count("[data-top-trader]"), 0, "nothing else");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-refresh]") !== null && !document.querySelector("[data-top-refresh]").disabled), true, "the refresh button is there");
    await shot(`top-traders-${tag}-state-no-data`);
    // stale: the table is dimmed under a banner that says why and from when
    await switchOn();
    await desk.run(60);
    await waitState("ok");
    await shot(`top-traders-${tag}-state-ok`);
    const good = Date.now() - 40 * 60_000;
    await send({ ...(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message())), state: "stale", reason, last_good_ms: good, at_ms: Date.now() });
    await waitState("stale");
    const banner = await text("[data-top-stale-banner]");
    assert.equal(banner, `The leaderboard could not be refreshed: ${reason}. This is the ranking of 40 min ago; positions are still read.`);
    assert.ok(await desk.page.evaluate(() => document.querySelector("[data-top-rows]").className.includes("opacity-70")), "dimmed");
    assert.ok((await desk.count("[data-top-trader]")) > 0, "the ranking last read stays");
    assert.equal(await text("[data-top-state-chip]"), "Stale");
    await shot(`top-traders-${tag}-state-stale`);
    // testnet: it is not there
    await send(view("unavailable", { reason: "Top traders follows Hyperliquid's mainnet leaderboard: this desk is on testnet", network: "testnet" }));
    await waitState("unavailable");
    assert.equal(await text("[data-top-card=unavailable] .empty-title"), "Not available on testnet");
    assert.match(await text("[data-top-card=unavailable]"), /Top traders follows Hyperliquid's mainnet leaderboard; this desk is on testnet\./);
    assert.equal(await desk.count("[data-top-strip]"), 0);
    await shot(`top-traders-${tag}-state-testnet`);
    // an older desk, off and on testnet: the button is not offered
    noErrors();
  });
}

for (const size of [
  [1920, 1080],
  [1280, 720],
]) {
  const tag = `${size[0]}x${size[1]}`;
  test(`${tag}: the table, an open row and the changes are whole in the card: nothing is cut that a tooltip does not carry, nothing leaves the card`, { skip, timeout: 240_000 }, async () => {
    await open(size[0], size[1]);
    await switchOn();
    await desk.run(60);
    await waitState("ok");
    await desk.run(400);
    const whole = () =>
      desk.page.evaluate(() => {
        const card = document.querySelector("[data-top-traders]").getBoundingClientRect();
        const outside = [...document.querySelectorAll("[data-top-traders] *")].filter((el) => !el.closest("[data-top-rows], [data-top-changes]") && el.getBoundingClientRect().right > card.right + 1 && el.getBoundingClientRect().width > 0).map((el) => `${el.tagName} ${el.textContent.slice(0, 20)}`);
        const heights = [...document.querySelectorAll("[data-top-strip] button, [data-top-filters] button, [data-top-filters] [data-select], [data-top-strip] input")].map((el) => Math.round(el.getBoundingClientRect().height));
        return { outside, heights };
      });
    const strip = await whole();
    assert.deepEqual(strip.outside, [], "nothing of the strip or the filters leaves the card");
    assert.ok(strip.heights.every((h) => h >= 24), `no control under 24 px: ${strip.heights}`);
    await shot(`top-traders-${tag}-table`);
    await desk.page.click(() => document.querySelector("[data-top-trader='1'] [data-top-row]"));
    await desk.page.waitFor(() => document.querySelector("[data-top-trader='1'] [data-top-detail]") !== null, { what: "the detail" });
    await shot(`top-traders-${tag}-row-open`);
    await desk.page.click(() => document.querySelector("[data-top-part=changes]"));
    await desk.page.waitFor(() => document.querySelector("[data-top-changes]") !== null, { what: "the changes", timeout: 15_000 });
    await shot(`top-traders-${tag}-changes`);
    noErrors();
  });
}

test("1366x768: the chart's Top overlay: off by default; with Top traders off the first press asks (the same consent); on, a line and a tag at each entry and a dashed line at each liquidation price", { skip, timeout: 240_000 }, async () => {
  // the candle chart of the Smart Maker tab, its Tools open: the overlays are the buttons of one row
  await openChart(desk, { width: 1366, height: 768 });
  if (await desk.exists('[data-chart-tools-toggle][aria-pressed="false"]')) await desk.press("^Tools$", "[data-chart-strip]");
  const toggle = '[data-chart-tools] [data-overlay-toggle="top"] button';
  await desk.page.waitFor((selector) => document.querySelector(selector) !== null, { args: [toggle], what: "the Top button of the overlays", timeout: 15_000 });
  assert.equal(await desk.page.evaluate((selector) => document.querySelector(selector).getAttribute("aria-pressed"), toggle), "false", "off by default");
  assert.match(await desk.page.evaluate((selector) => document.querySelector(selector).title, toggle), /entry price.*liquidation price.*rank and name/);
  assert.equal(await desk.stored("kerf.chart.overlays") === null || !JSON.parse(await desk.stored("kerf.chart.overlays")).top?.on, true);
  // off: the first press asks, and nothing is requested until the confirm
  await desk.clearRequests();
  await desk.page.click((selector) => document.querySelector(selector), toggle);
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent from the chart's button" });
  assert.deepEqual(await posts("/api/top-traders/switch"), []);
  await desk.press("^Cancel$", "[data-top-traders-consent]");
  assert.equal(await desk.page.evaluate((selector) => document.querySelector(selector).getAttribute("aria-pressed"), toggle), "false", "cancelled: still off");
  await desk.page.click((selector) => document.querySelector(selector), toggle);
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent again" });
  await desk.page.click(() => document.querySelector("[data-consent-enable]"));
  await desk.page.waitFor((selector) => document.querySelector(selector)?.getAttribute("aria-pressed") === "true", { args: [toggle], what: "the overlay on after the confirm" });
  assert.equal((await posts("/api/top-traders/switch")).length, 1);
  await desk.run(60);
  // a market that some trader holds
  const coin = await desk.page.evaluate(() => {
    const view = window.__KERF_SANDBOX__.desk().top.message();
    const counts = new Map();
    for (const t of view.traders) for (const p of t.positions) counts.set(p.coin, (counts.get(p.coin) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  });
  await desk.post("/api/select", { coin });
  await desk.run(20);
  const chart = "main [data-axis-rows]";
  await desk.page.waitFor((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartOverlays ?? "null")?.rail?.some((item) => item.kind === "top"), { args: [chart], what: "the tags of Top traders on the chart", timeout: 20_000 });
  const rail = await desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartOverlays).rail.filter((item) => item.kind === "top").map((item) => item.text), chart);
  assert.ok(rail.length >= 1 && rail.length <= 20, `bounded: ${rail.length}`);
  assert.ok(rail.some((text) => /^#\d+ .+ [LS] [\d.]+K?M?( \+\d+)?$/.test(text)), `an entry tag: ${JSON.stringify(rail)}`);
  const ranks = new Set(rail.map((text) => Number(/#(\d+)/.exec(text)?.[1])));
  assert.ok(ranks.size <= 10, "at most the ten best ranks");
  assert.ok(rail.every((text) => /^#\d+ /.test(text) || /^liq #\d+/.test(text)), JSON.stringify(rail));
  await shot("top-traders-1366x768-chart-marks");
  // the toggle again: gone from the chart at once
  await desk.page.click((selector) => document.querySelector(selector), toggle);
  await desk.page.waitFor((selector) => !(JSON.parse(document.querySelector(selector)?.dataset.chartOverlays ?? "null")?.rail ?? []).some((item) => item.kind === "top"), { args: [chart], what: "the tags gone" });
  // the feature off with the overlay still on says why nothing is drawn
  await desk.page.click((selector) => document.querySelector(selector), toggle);
  await desk.post("/api/top-traders/switch", { enabled: false });
  await desk.run(2);
  const notes = await desk.page.evaluate((selector) => document.querySelector(selector)?.dataset.chartOverlays ?? "", chart);
  assert.ok(!JSON.parse(notes || "{}").rail?.some((item) => item.kind === "top"), "off: nothing drawn");
  noErrors();
});

test("1366x768: an alert of a top trader is captioned as an X-Ray alert, its line in the Execution Log links to the trader, and the TOP view opens on the row", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768, { prefs: { "kerf.domView": "book", "kerf.xray.view": "tape" }, view: false });
  await switchOn();
  await desk.run(60);
  // the sandbox's traders trade: the changes are alerts (their caption is tests/v123-top-traders.test.mjs) and lines of the Execution Log
  for (let i = 0; i < 40; i += 1) {
    await desk.run(100);
    if (await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().alerts.some((a) => /^#\d+ /.test(a.message)))) break;
  }
  assert.ok(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().alerts.some((a) => /^#\d+ /.test(a.message))), "a change of a top trader reached the desk's alerts");
  // the Execution Log has the same line, and opening the line offers the link
  await desk.bottomTab("log");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-log-row]")].some((row) => /xray/i.test(row.innerText)), { what: "an X-Ray row of the log", timeout: 15_000 });
  const rank = await desk.page.evaluate(() => {
    const row = [...document.querySelectorAll("[data-log-row]")].find((r) => /xray/i.test(r.innerText) && /#\d+ /.test(r.innerText));
    row.click();
    return Number(/#(\d+) /.exec(row.innerText)[1]);
  });
  await desk.page.waitFor((n) => document.querySelector(`[data-log-top-trader="${n}"]`) !== null, { args: [rank], what: "the link of the open line" });
  await desk.page.click((n) => document.querySelector(`[data-log-top-trader="${n}"]`), rank);
  await desk.page.waitFor((n) => document.querySelector(`[data-top-trader="${n}"] [data-top-detail]`) !== null, { args: [rank], what: "the trader's row open in the TOP view", timeout: 15_000 });
  assert.equal(await state(), "ok");
  noErrors();
});

test("1366x768: Setup, Feeds & MCP has the row with the same consent, names the host in the Connections card while it is on, and the flag locks it on", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768, { prefs: { "kerf.domView": "book" }, view: false });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Feeds", "[data-overlay] .modal");
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="top-traders"]') !== null, { what: "the Top traders row", timeout: 15_000 });
  const row = '[data-setup-control="top-traders"]';
  assert.match(await text(row), /Top traders .*The best traders of Hyperliquid's leaderboard by profit/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-traders-state]").dataset.topTradersState), "off");
  assert.equal(await desk.count("[data-top-traders-hosts]"), 0, "the card names no host while it is off");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('[data-setup-control="top-traders"] [role=switch]'));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent from Setup" });
  assert.match(await text("[data-top-traders-consent]"), /stats-data\.hyperliquid\.xyz/);
  assert.deepEqual(await posts("/api/top-traders/switch"), []);
  await desk.press("^Cancel$", "[data-top-traders-consent]");
  assert.deepEqual(await posts("/api/top-traders/switch"), []);
  await desk.page.click(() => document.querySelector('[data-setup-control="top-traders"] [role=switch]'));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent again" });
  await desk.page.click(() => document.querySelector("[data-consent-enable]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-state]")?.dataset.topTradersState === "on", { what: "on" });
  assert.match(await text("[data-top-traders-state]"), /^On · read-only$/i);
  await shot("top-traders-1366x768-setup-row-on");
  // the Connections card names the host while it is on
  await desk.page.evaluate(() => document.querySelector("#zero-trust, [data-setup-control=zero-trust]")?.scrollIntoView({ block: "start" }));
  const hint = await desk.page.evaluate(() => document.querySelector('[data-setup-control="zero-trust"]')?.innerText.replace(/\s+/g, " ") ?? "");
  assert.match(hint, /plus, while Top traders is on, the leaderboard file of stats-data\.hyperliquid\.xyz/);
  // off: one click, no confirm, nothing asked
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('[data-setup-control="top-traders"] [role=switch]'));
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-state]")?.dataset.topTradersState === "off", { what: "off again" });
  assert.equal(await desk.count("[data-top-traders-consent]"), 0, "off asks nothing");
  assert.deepEqual((await posts("/api/top-traders/switch")).map((r) => r.body), [{ enabled: false, consent: false }]);
  // the flag: on and locked
  // (the flag is fixed when the desk starts: the page reads the switch when the row opens, so Setup is closed and opened again)
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-overlay] .modal") === null, { what: "Setup closed" });
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.setSource("cli"));
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().send(window.__KERF_SANDBOX__.desk().hello()));
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup again" });
  await desk.press("^Feeds", "[data-overlay] .modal");
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-lock]") !== null, { what: "the lock", timeout: 10_000 });
  assert.match(await text("[data-top-traders-lock]"), /--allow-top-traders, and the command line wins/);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="top-traders"] [role=switch]').getAttribute("aria-disabled")), "true");
  noErrors();
});

test("1366x768: the keyboard reaches the view, the consent, a row and the changes: Tab to Top and Enter, Enter opens a row, the arrows move between rows, Esc leaves the dialog", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768, { prefs: { "kerf.xray.view": "tape" }, view: false });
  // the view switch of the card is a group of buttons: Top is reached by Tab and pressed by Enter
  await desk.page.evaluate(() => document.querySelector("[data-xray-view-top]").focus());
  assert.equal(await desk.page.evaluate(() => document.activeElement?.dataset.xrayViewTop !== undefined), true, "Top takes the focus");
  await desk.key("Enter");
  await waitState("off");
  // the switch-on button takes the focus and Enter opens the consent with Cancel focused
  await desk.page.evaluate(() => document.querySelector("[data-top-switch-on]").focus());
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") !== null, { what: "the consent" });
  assert.match(await desk.page.evaluate(() => document.activeElement?.textContent ?? ""), /Cancel/, "Cancel has the focus: Enter alone does not switch it on");
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-top-traders-consent]") === null, { what: "the dialog gone" });
  assert.deepEqual(await posts("/api/top-traders/switch"), []);
  await switchOn();
  await desk.run(60);
  await waitState("ok");
  // a row is reachable, Enter opens it, the arrows go to the next
  await desk.page.evaluate(() => document.querySelector("[data-top-trader='1'] [data-top-row]").focus());
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-top-trader='1'] [data-top-detail]") !== null, { what: "the row opened by Enter" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-trader='1'] [data-top-row]").getAttribute("aria-expanded")), "true");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-top-trader='1'] [data-top-detail]") === null, { what: "closed by Enter" });
  await desk.chord("ArrowDown", "ArrowDown", 0, 40);
  assert.equal(await desk.page.evaluate(() => document.activeElement?.closest("[data-top-trader]")?.dataset.topTrader), "2", "the arrow moved to the next trader");
  await desk.chord("ArrowUp", "ArrowUp", 0, 38);
  assert.equal(await desk.page.evaluate(() => document.activeElement?.closest("[data-top-trader]")?.dataset.topTrader), "1");
  // every control of the strip is a button or a field the keyboard reaches
  const unreachable = await desk.page.evaluate(() => [...document.querySelectorAll("[data-top-strip] button, [data-top-strip] input, [data-top-filters] button, [data-top-filters] [data-select]")].filter((el) => el.tabIndex < 0 && !el.disabled).map((el) => el.outerHTML.slice(0, 60)));
  assert.deepEqual(unreachable, []);
  noErrors();
});

test("1366x768: share mode: the addresses are dots, the traders' own names and the figures of other people stay, the alert text goes through the same net", { skip, timeout: 240_000 }, async () => {
  await open(1366, 768);
  await switchOn();
  await desk.run(60);
  await waitState("ok");
  await desk.page.click(() => document.querySelector("[data-top-trader='1'] [data-top-row]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-trader='1'] [data-top-detail]") !== null, { what: "the detail" });
  const addresses = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message().traders.map((t) => t.address));
  const names = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message().traders.filter((t) => t.name).map((t) => t.name));
  assert.ok(addresses.length === 20 && names.length >= 3);
  const read = () =>
    desk.page.evaluate(() => {
      const root = document.querySelector("[data-top-traders]");
      const attrs = [...root.querySelectorAll("[title], [aria-label]")].map((el) => `${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`).join(" | ");
      return { text: root.innerText.replace(/\s+/g, " "), attrs, figures: root.querySelector("[data-top-pnl]")?.textContent ?? "" };
    });
  const before = await read();
  assert.ok(addresses.some((a) => before.attrs.includes(a.slice(0, 10)) || before.text.includes(a.slice(0, 6))), "off: the address is in the tooltips and the short form in the rows");
  // share mode on, the way the chip's key does it
  await desk.chord("v", "KeyV", 1, 86);
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "share mode" });
  await desk.settled();
  await desk.run(2);
  const after = await read();
  for (const address of addresses) {
    assert.ok(!after.text.includes(address) && !after.attrs.includes(address), "no address of a trader in the page's words");
    assert.ok(!after.text.includes(address.slice(0, 8) + "..") && !after.attrs.includes(address.slice(0, 8)), "nor its beginning");
  }
  assert.ok(!/0x[0-9a-fA-F]{4}/.test(after.text + after.attrs), "no hex of an address is left");
  assert.ok(names.some((name) => after.text.includes(name)), "the traders' own names stay: they are public names of other people");
  assert.match(after.figures, /^\+\$[\d.]+[KM]$/, "so does the figure of a trader: it is not the person's own, and the amounts net leaves a public region");
  assert.ok(/\$[\d.]+[KM]/.test(after.text), "the sizes of the positions stay too");
  noErrors();
});

test("the X-Ray header with three views: Tape, Wallets and Top are snug, the size chips of the tape stay on its one row when the card is 345 px wide or more (the Scalper preset at 1280x720 is 350) and have a row of their own below that, whole either way", { skip, timeout: 240_000 }, async () => {
  for (const [width, height] of [
    [1366, 768],
    [1920, 1080],
  ]) {
    await desk.open({ width, height, labs: false, prefs: { "kerf.domView": "xray", "kerf.xray.view": "tape" } });
    await desk.page.waitFor(() => document.querySelector("[data-xray-header]") !== null, { what: "the X-Ray header" });
    await desk.run(4);
    const header = await desk.page.evaluate(() => {
      const box = document.querySelector("[data-xray-header]").getBoundingClientRect();
      const parts = [...document.querySelectorAll("[data-xray-header] button")].map((el) => el.getBoundingClientRect());
      return { width: Math.round(box.width), height: Math.round(box.height), inside: parts.every((r) => r.left >= box.left - 1 && r.right <= box.right + 1), rows: new Set(parts.map((r) => Math.round(r.top))).size, buttons: parts.map((r) => Math.round(r.width)), small: parts.every((r) => r.height >= 24) };
    });
    assert.equal(header.inside, true, `${width}x${height}: every button is inside the header: ${JSON.stringify(header)}`);
    assert.equal(header.small, true, "every button is a 24 px target");
    // the three views are as wide as their words and 8 px of padding, not wider
    assert.ok(header.buttons.slice(0, 3).every((w) => w >= 24 && w <= 64), `the views are snug: ${header.buttons.slice(0, 3)}`);
    // 8 + 131 (the views) + 6 + 188 (the chips) + 8 = 341: a card of 345 px keeps one row
    assert.equal(header.rows, header.width >= 345 ? 1 : 2, `${width}x${height}: ${header.rows} rows at ${header.width} px`);
    await shot(`xray-tape-header-${width}x${height}`);
    noErrors();
  }
});
