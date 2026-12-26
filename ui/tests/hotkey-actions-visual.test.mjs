// Every action of the hotkey catalogue, pressed by its key in a real browser on the desk's simulated core: the order or the change it
// sends, the page it goes to, the chart it moves. And the same keys, each one, silent while the execution switch is off, while a field
// has the focus, behind a dialog and on a stale market. The unit tests of the rules (hotkey-rules.test.mjs) say the same of the
// resolver; this says it of the page.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ACTIONS } from "../src/hotkeyCatalog.ts";
import { openChart, read } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { press, pressRepeated } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("hotkey-actions");
});

after(async () => {
  await desk?.stop();
});

// the actions the brief gives no key get one here, through the saved settings, which also tests that a saved binding is read at the start (Cancel orders on this market and, since v1.1.4, Reverse Position have no default key: Esc never cancels orders; since v1.2.0 nor have the four fixed-share closes)
// the letters are the ones no default of v1.2.0 uses on Ctrl+Alt (B S J K Z E Q A D are taken)
const EXTRA = { reverse: "Ctrl+Alt+R", cancel_market: "Ctrl+Alt+C", toggle_one_click: "Ctrl+Alt+U", size_half: "Ctrl+Alt+H", size_double: "Ctrl+Alt+G", chart_lock: "Ctrl+Alt+L", tab_radar: "Ctrl+Alt+V", tab_pairs: "Ctrl+Alt+W", tab_smart: "Ctrl+Alt+N", tab_guard: "Ctrl+Alt+Y", close_25: "Ctrl+Alt+T", close_50: "Ctrl+Alt+F", close_75: "Ctrl+Alt+M", close_100: "Ctrl+Alt+P" };
const SETTINGS = JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings: EXTRA } } });
const keyOf = (id) => EXTRA[id] ?? ACTIONS.find((action) => action.id === id).default;
const prefs = (execOn) => ({ "kerf.sandbox.prefs": SETTINGS, "kerf.hotkeys": execOn ? "on" : "off" });
// the chart's own section (its first-run card is shown already) beside the hotkeys
const WITH_CHART = JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false }, hotkeys: { v: 1, bindings: EXTRA } } });

// the routes that trade, cancel or change an order: a silent key sends none of them
const TRADING_ROUTES = ["/api/chase/start", "/api/order/market", "/api/oneclick/order", "/api/orders/cancel-last", "/api/cancel-market", "/api/cancel-all", "/api/flatten-all", "/api/positions/breakeven", "/api/positions/close", "/api/positions/chase-exit", "/api/positions/reverse", "/api/positions/chase-close", "/api/oneclick/arm"];
const EXEC_ACTIONS = ACTIONS.filter((action) => action.gate !== "free");

const sentTo = (route) => desk.requests(route);
const allTrading = async () => (await Promise.all(TRADING_ROUTES.map(sentTo))).flat();
const waitRequest = (route, what) => desk.page.waitFor((r) => window.__KERF_SANDBOX__.requests.some((q) => q.path.split("?")[0] === r), { args: [route], what });
/** presses the key and waits for the request it sends; the body of the last one */
async function fire(id, route, what = id) {
  await desk.clearRequests();
  await press(desk, keyOf(id));
  await waitRequest(route, `${what} to send ${route}`);
  return (await sentTo(route)).at(-1).body;
}
const openPosition = async (isBuy = true) => {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: isBuy, usd: 3000 });
  await desk.run(4);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "HYPE"), { what: "a position on HYPE" });
};
const toasts = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] > div')].map((el) => el.innerText.replace(/\s+/g, " ").trim()));
const intervalPref = () => desk.page.evaluate(() => localStorage.getItem("kerf.candleInterval"));

test("every key of the catalogue has a case here: no action is left without a test of the page", () => {
  const covered = new Set([
    "buy_maker", "sell_maker", "buy_market", "sell_market", "join_bid", "join_ask", "cancel_last", "take_now", "cancel_market", "cancel_all", "flatten_all", "stop_to_be", "reverse", "close_25", "close_50", "close_75", "close_100", "chase_exit", "quick_close_25", "quick_close_50", "toggle_sync", "toggle_one_click", "size_half", "size_double",
    ...ACTIONS.filter((action) => /^(tf|workspace|account)_\d$/.test(action.id)).map((action) => action.id),
    "chart_reset", "chart_auto", "chart_fit", "chart_lock", "toggle_crosshair", "toggle_magnet", "key_levels", "tool_rr", "tool_hline",
    "tab_radar", "tab_pairs", "tab_smart", "tab_guard", "open_analytics", "layouts_menu", "pop_out_chart", "palette", "hotkey_help", "open_setup",
    // v1.2.3: the keys of an agent's proposal act on a proposal, not on a market: tested in v123-proposals-visual.test.mjs
    "proposal_confirm", "proposal_reject",
    // v1.2.3: share mode's key hides the page's addresses and amounts, it trades nothing: tested in v123-share-ui.test.mjs
    "toggle_share",
    // v1.3: the keys of the new desk (its modes, the focus mode, the drawers) move nothing on the classic desk these cases walk: tested in v130-desk-visual.test.mjs
    "mode_trading", "mode_review", "mode_automation", "mode_bots", "focus_mode", "drawer_markets", "drawer_xray", "drawer_dossier", "drawer_top", "drawer_pulse", "drawer_news",
  ]);
  assert.deepEqual(ACTIONS.map((action) => action.id).filter((id) => !covered.has(id)), []);
});

test("silent: with the execution switch off no key that trades sends anything, a stale market blocks every one that sends and none that cancels, Cancel All is always on", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: prefs(false) });
  await openPosition();
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.clearRequests();
  for (const action of EXEC_ACTIONS.filter((candidate) => candidate.gate === "exec")) await press(desk, keyOf(action.id));
  await desk.run(2);
  assert.deepEqual(await allTrading(), [], "the switch is off");
  assert.equal(await desk.exists("[aria-modal=true]"), false, "no Reverse or Flatten confirmation opened");
  // Cancel All is on whatever the switch says
  await press(desk, keyOf("cancel_all"));
  await waitRequest("/api/cancel-all", "Cancel All with the switch off");
  // the help is always on too
  await press(desk, "?");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-help]")), { what: "the hotkey list" });
  await press(desk, "?");
  await desk.page.waitFor(() => !document.querySelector("[data-hotkey-help]"), { what: "the list closed by its own key" });
  assert.deepEqual(desk.page.errors, []);
});

test("silent: with a field in focus, behind Setup, and on a stale market, each key of the trading groups sends nothing", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: prefs(true) });
  await openPosition();
  await desk.post("/api/oneclick/arm", { on: true });
  const gated = EXEC_ACTIONS;
  // the size field of the Smart Maker form
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  const focusSize = () => desk.page.evaluate(() => {
    const field = [...document.querySelectorAll("main label")].find((label) => /^size/i.test(label.innerText.trim()))?.querySelector("input");
    field?.focus();
    return document.activeElement === field && field !== undefined;
  });
  assert.equal(await focusSize(), true, "the size field is in focus");
  await desk.clearRequests();
  for (const action of gated) await press(desk, keyOf(action.id));
  await desk.run(2);
  assert.deepEqual(await allTrading(), [], "typing in the size field");
  assert.equal(await desk.exists("[aria-modal=true]"), false);
  await desk.page.evaluate(() => document.activeElement?.blur());
  // behind a dialog
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.clearRequests();
  // Cancel All is the safety key, heard behind a dialog (checked after the loop); Esc is no trading key: behind a dialog it closes the dialog, which is its own check below
  for (const action of gated.filter((candidate) => candidate.id !== "cancel_all")) await press(desk, keyOf(action.id));
  await desk.run(2);
  assert.deepEqual(await allTrading(), [], "behind Setup");
  assert.equal(await desk.exists("[data-setup]"), true, "Setup is still open");
  await desk.clearRequests();
  // a field of Setup may hold the focus (there the key is the letter it types: that is the one case Cancel All is silent in); the focus is off it here
  await desk.page.evaluate(() => document.activeElement?.blur());
  await press(desk, keyOf("cancel_all"));
  await waitRequest("/api/cancel-all", "Cancel All behind Setup");
  assert.equal(await desk.exists("[data-setup]"), true, "Cancel All did not close the dialog it was pressed behind");
  assert.deepEqual((await allTrading()).map((request) => request.path), ["/api/cancel-all"], "and it is the only thing that went out");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  assert.equal((await sentTo("/api/cancel-market")).length, 0, "Esc closed the dialog and cancelled nothing");
  // and with nothing open Esc cancels nothing either: it is bound to no action
  await desk.clearRequests();
  await desk.key("Escape");
  await desk.run(2);
  assert.deepEqual(await allTrading(), [], "a bare Esc sends no order and no cancel");
  // a stale market: the sandbox's reconnect drill
  await desk.post("/api/drill/reconnect", {});
  await desk.run(1);
  await desk.page.waitFor(() => Object.keys(window.__KERF_SANDBOX__.desk().state().stale ?? {}).length > 0, { what: "stale data" });
  await desk.clearRequests();
  for (const action of gated.filter((candidate) => candidate.needs.includes("fresh"))) await press(desk, keyOf(action.id));
  await desk.run(1);
  assert.deepEqual((await allTrading()).map((request) => request.path), [], "stale data blocks every key that sends");
  assert.equal(await desk.exists("[aria-modal=true]"), false, "not even a confirmation");
  assert.ok((await toasts()).some((text) => /hotkey not sent: stale market data/i.test(text)), "and says why");
  // the cancels are never blocked by stale data
  await press(desk, keyOf("cancel_market"));
  await waitRequest("/api/cancel-market", "Cancel orders with stale data");
  await press(desk, keyOf("cancel_all"));
  await waitRequest("/api/cancel-all", "Cancel All with stale data");
  assert.deepEqual(desk.page.errors, []);
});

test("the trading keys send what the brief says: Smart Maker, market orders, joining the touch, the cancels, the stop, the closes, Chase Exit, Reverse and Flatten's confirmation", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: prefs(true) });
  const hype = () => desk.page.evaluate(() => {
    const m = window.__KERF_SANDBOX__.desk().byCoin.get("HYPE");
    return { bid: m.bid, ask: m.ask };
  });
  // Smart Maker: the touch with the form's size
  let body = await fire("buy_maker", "/api/chase/start");
  assert.deepEqual([body.coin, body.is_buy, body.usd, body.offset_ticks], ["HYPE", true, 1000, 0], "Ctrl+Alt+B");
  await desk.run(2);
  await desk.post("/api/cancel-all", {});
  body = await fire("sell_maker", "/api/chase/start");
  assert.deepEqual([body.coin, body.is_buy, body.usd], ["HYPE", false, 1000], "Ctrl+Alt+S");
  // Take Now: what is left of the working Smart Maker goes to market, as the same task (v1.3)
  const working = (await desk.state()).chases.find((chase) => !chase.outcome);
  body = await fire("take_now", "/api/chase/take");
  assert.deepEqual(body, { id: working.id }, "Ctrl+Shift+M");
  await desk.page.waitFor(() => /taking what is left of Smart Maker/i.test(document.body.innerText), { what: "its toast" });
  await desk.run(1);
  assert.equal((await desk.state()).chases.find((chase) => chase.id === working.id).outcome, "done");
  await desk.post("/api/close", { coin: "HYPE" }).catch(() => {});
  await desk.post("/api/cancel-all", {});
  // market orders: an IOC through the touch with the form's size
  body = await fire("buy_market", "/api/order/market");
  assert.deepEqual(body, { coin: "HYPE", is_buy: true, usd: 1000 }, "Ctrl+Shift+B");
  await desk.run(3);
  body = await fire("sell_market", "/api/order/market");
  assert.deepEqual(body, { coin: "HYPE", is_buy: false, usd: 1000 }, "Ctrl+Shift+S");
  await desk.run(3);
  await openPosition();
  // joining the touch needs 1-click: locked, the key says so; unlocked, it posts at the touch
  await desk.post("/api/oneclick/arm", { on: false });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().one_click === false, { what: "1-click locked" });
  await desk.clearRequests();
  await press(desk, keyOf("join_bid"));
  await desk.page.waitFor(() => /hotkey not sent: 1-click trading is locked/i.test(document.body.innerText), { what: "the reason" });
  assert.equal((await sentTo("/api/oneclick/order")).length, 0);
  await desk.dismissToasts();
  await press(desk, keyOf("toggle_one_click"));
  // the first time it asks (v1.3.1): the key alone unlocks nothing
  await desk.page.waitFor(() => document.querySelector("[data-one-click-question]") !== null, { what: "the question" });
  assert.equal((await sentTo("/api/oneclick/arm")).length, 0);
  await desk.page.click(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.innerText.trim() === "Turn on"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().one_click === true, { what: "1-click unlocked by its key" });
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the question gone" });
  assert.deepEqual((await sentTo("/api/oneclick/arm")).at(-1).body, { on: true });
  body = await fire("join_bid", "/api/oneclick/order");
  const touch = await hype();
  assert.deepEqual([body.coin, body.is_buy, body.usd], ["HYPE", true, 1000], "Ctrl+Alt+J");
  assert.ok(Math.abs(body.px - touch.bid) / touch.bid < 0.0005, `the best bid ${touch.bid}, sent ${body.px}`);
  await desk.run(1);
  body = await fire("join_ask", "/api/oneclick/order");
  assert.deepEqual([body.coin, body.is_buy, body.usd], ["HYPE", false, 1000], "Ctrl+Alt+K");
  assert.ok(Math.abs(body.px - (await hype()).ask) / touch.ask < 0.0005, "the best ask");
  await desk.run(1);
  // Cancel Last cancels the newest of the two resting orders, then the other
  const resting = (await desk.state()).orders.filter((order) => !order.tpsl && !order.trigger_px);
  assert.ok(resting.length >= 2, `two resting orders (${resting.length})`);
  body = await fire("cancel_last", "/api/orders/cancel-last");
  assert.deepEqual(body, { coin: "HYPE" });
  await desk.page.waitFor(() => /canceled the last order/i.test(document.body.innerText), { what: "its toast" });
  assert.equal((await desk.state()).orders.filter((order) => !order.tpsl && !order.trigger_px).length, resting.length - 1);
  // the key given to Cancel orders on this market cancels the orders of the market, Ctrl+Shift+X every order
  body = await fire("cancel_market", "/api/cancel-market");
  assert.deepEqual(body, { coin: "HYPE" });
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((touch.bid * 0.99).toFixed(3)), usd: 100 });
  await fire("cancel_all", "/api/cancel-all");
  // the position keys: the stop to breakeven, the closes by share, Chase Exit
  body = await fire("stop_to_be", "/api/positions/breakeven");
  assert.deepEqual(body, { coin: "HYPE" }, "Ctrl+Alt+E");
  for (const [id, fraction, maker] of [["close_25", 0.25, false], ["close_50", 0.5, true], ["close_75", 0.75, false]]) {
    body = await fire(id, "/api/positions/close");
    assert.deepEqual(body, { coin: "HYPE", fraction, maker }, id);
    await desk.run(4);
    await desk.post("/api/cancel-all", {});
    await openPosition();
  }
  // the quick closes go the way the quick buttons go: a Chase Exit of the share by default (Ctrl+Alt+A, Ctrl+Alt+D)
  for (const [id, fraction] of [["quick_close_25", 0.25], ["quick_close_50", 0.5]]) {
    body = await fire(id, "/api/positions/chase-exit");
    assert.deepEqual(body, { coin: "HYPE", fraction }, id);
    await desk.page.waitFor((n) => [...document.querySelectorAll('[role="status"] > div')].some((el) => el.innerText.includes(`quick close ${n}%`)), { args: [fraction * 100], what: "its toast" });
    assert.equal((await sentTo("/api/positions/close")).length, 0, `${id} is no market close`);
    await desk.run(4);
    await desk.post("/api/cancel-all", {});
    await openPosition();
  }
  body = await fire("chase_exit", "/api/positions/chase-exit");
  assert.deepEqual(body, { coin: "HYPE", fraction: 1 }, "Ctrl+Alt+Q");
  await desk.page.waitFor(() => /chase exit #\d+/i.test(document.body.innerText), { what: "its toast" });
  await desk.post("/api/cancel-all", {});
  assert.ok((await desk.state()).chase_exits.length >= 1, "the core lists it as a chase exit");
  await desk.run(2);
  body = await fire("close_100", "/api/positions/close");
  assert.deepEqual(body, { coin: "HYPE", fraction: 1, maker: false }, "the key given to Close 100%");
  await desk.run(4);
  assert.equal((await desk.state()).positions.length, 0, "the whole position went");
  await openPosition();
  // Reverse asks first while 1-click is locked
  await desk.post("/api/oneclick/arm", { on: false });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().one_click === false, { what: "1-click locked" });
  await desk.clearRequests();
  await press(desk, keyOf("reverse"));
  await desk.page.waitFor(() => Boolean(document.querySelector("[aria-modal=true]")), { what: "Reverse's confirmation" });
  assert.equal((await sentTo("/api/positions/reverse")).length, 0, "nothing is sent before the confirmation");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[aria-modal=true]"), { what: "the confirmation answered" });
  // Flatten All: the key only opens the confirmation, whatever it is bound to
  await press(desk, keyOf("flatten_all"));
  await desk.page.waitFor(() => /flatten all/i.test(document.querySelector("[aria-modal=true]")?.innerText ?? ""), { what: "Flatten All's confirmation" });
  assert.equal((await sentTo("/api/flatten-all")).length, 0, "nothing is closed before the confirmation");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[aria-modal=true]"), { what: "answered" });
  assert.equal((await sentTo("/api/flatten-all")).length, 0);
  assert.deepEqual(desk.page.errors, []);
});

test("the size keys halve and double the form's size (a held key repeats), and the cap of Setup stops a hotkey order above it", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: prefs(true) });
  // the same key within 0.4 s of its answer sends nothing (src/pressGuard.ts)
  const again = () => new Promise((done) => setTimeout(done, 450));
  const size = async () => {
    await again();
    await desk.clearRequests();
    await press(desk, keyOf("buy_market"));
    await waitRequest("/api/order/market", "a market buy");
    return (await sentTo("/api/order/market")).at(-1).body.usd;
  };
  assert.equal(await size(), 1000);
  await press(desk, keyOf("size_half"));
  await desk.page.waitFor(() => /smart maker size \$500/i.test(document.body.innerText), { what: "its toast" });
  assert.equal(await size(), 500);
  await press(desk, keyOf("size_double"));
  await press(desk, keyOf("size_double"));
  assert.equal(await size(), 2000);
  // a held key repeats: three keydowns, three halvings
  await pressRepeated(desk, keyOf("size_half"), 3);
  assert.equal(await size(), 250);
  // a key held on any other action does not repeat: one request, not three
  await again();
  await desk.clearRequests();
  await pressRepeated(desk, keyOf("buy_market"), 3);
  await desk.run(1);
  assert.equal((await sentTo("/api/order/market")).length, 1, "auto-repeat is ignored");
  // the cap: a hotkey order above it is refused with the reason, and nothing is sent
  await desk.page.evaluate(() => {
    const prefs = JSON.parse(localStorage.getItem("kerf.sandbox.prefs"));
    prefs.sections.trading = { v: 1, max_notional_usd: 200 };
    localStorage.setItem("kerf.sandbox.prefs", JSON.stringify(prefs));
  });
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk" });
  await desk.run(8);
  await desk.clearRequests();
  await press(desk, keyOf("buy_market"));
  await desk.page.waitFor(() => /above your hotkey cap of \$200/i.test(document.body.innerText), { what: "the cap's reason" });
  assert.equal((await sentTo("/api/order/market")).length, 0, "nothing was sent above the cap");
  await press(desk, keyOf("buy_maker"));
  await desk.run(2);
  assert.equal((await sentTo("/api/chase/start")).length, 0, "nor a Smart Maker");
  await press(desk, keyOf("size_half"));
  await press(desk, keyOf("size_half"));
  await press(desk, keyOf("size_half"));
  assert.equal(await size(), 125, "the form's size within the cap goes");
  assert.deepEqual(desk.page.errors, []);
});

test("the chart keys: timeframes 1 to 6, the scale (Auto, Fit, Reset, Lock), the crosshair and the magnet, the two drawing tools", { skip }, async () => {
  await openChart(desk, { width: 1536, height: 864, prefs: { "kerf.sandbox.prefs": WITH_CHART, "kerf.hotkeys": "on" } });
  for (const [n, interval] of [[2, "5m"], [3, "15m"], [4, "30m"], [5, "1h"], [6, "4h"], [1, "1m"]]) {
    await press(desk, keyOf(`tf_${n}`));
    await desk.page.waitFor((want) => localStorage.getItem("kerf.candleInterval") === want, { args: [interval], what: `the chart on ${interval}` });
  }
  assert.equal(await intervalPref(), "1m");
  const scale = async () => (await read(desk)).scale;
  assert.equal(await scale(), "auto");
  await press(desk, keyOf("chart_fit"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartScale === "manual", { what: "Fit makes the scale manual" });
  await press(desk, keyOf("chart_auto"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartScale === "auto", { what: "Auto-scale" });
  await press(desk, keyOf("chart_fit"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartScale === "manual", { what: "manual again" });
  await press(desk, keyOf("chart_reset"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartScale === "auto", { what: "Reset" });
  assert.equal((await read(desk)).lock, "off");
  await press(desk, keyOf("chart_lock"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartLock === "on", { what: "the lock" });
  await press(desk, keyOf("chart_lock"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartLock === "off", { what: "unlocked" });
  assert.equal((await read(desk)).crosshair, "on");
  await press(desk, keyOf("toggle_crosshair"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartCrosshair === "off", { what: "the crosshair off" });
  await press(desk, keyOf("toggle_crosshair"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartCrosshair === "on", { what: "the crosshair on" });
  assert.equal((await read(desk)).magnet, "off");
  await press(desk, keyOf("toggle_magnet"));
  await desk.page.waitFor(() => document.querySelector("main [data-axis-rows]")?.dataset.chartMagnet === "on", { what: "the magnet" });
  await press(desk, keyOf("toggle_magnet"));
  // Alt+Y turns Crosshair Sync over (one chart here: it says so, and keeps the choice for the day a second chart is shown)
  const syncPref = () => desk.page.evaluate(() => localStorage.getItem("kerf.chart.sync"));
  assert.notEqual(await syncPref(), "off");
  await press(desk, keyOf("toggle_sync"));
  await desk.page.waitFor(() => localStorage.getItem("kerf.chart.sync") === "off", { what: "Crosshair Sync off" });
  await press(desk, keyOf("toggle_sync"));
  await desk.page.waitFor(() => localStorage.getItem("kerf.chart.sync") === "on", { what: "Crosshair Sync on" });
  // L shows and hides the key levels (the toolbar's Levels button says the same)
  const levelsOn = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.chart.overlays") ?? "null")?.levels?.on === true);
  assert.equal(await levelsOn(), false);
  await press(desk, keyOf("key_levels"));
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.chart.overlays") ?? "null")?.levels?.on === true, { what: "the key levels on" });
  await press(desk, keyOf("key_levels"));
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.chart.overlays") ?? "null")?.levels?.on === false, { what: "the key levels off" });
  // the drawing tools arm: the live R:R box, then (Esc lets go) the horizontal line
  await press(desk, keyOf("tool_rr"));
  await desk.page.waitFor(() => Boolean(document.querySelector('main button[aria-pressed="true"][title^="live R:R box"]')), { what: "the R:R box armed" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector('main button[aria-pressed="true"][title^="live R:R box"]'), { what: "the tool let go" });
  await press(desk, keyOf("tool_hline"));
  await desk.page.waitFor(() => Boolean(document.querySelector('main button[aria-pressed="true"][title^="H-Line / Ray"]')), { what: "the line armed" });
  await desk.key("Escape");
  // none of them works in a field
  const before = await read(desk);
  await desk.page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "probe-field";
    document.body.appendChild(input);
    input.focus();
  });
  await press(desk, keyOf("tf_2"));
  await press(desk, keyOf("chart_fit"));
  assert.equal(await intervalPref(), "1m", "a digit typed in a field is not a timeframe");
  assert.equal(await scale(), before.scale, "Fit typed in a field does nothing");
  assert.deepEqual(desk.page.errors, []);
});

test("the navigation keys: the classic pages through Alt+1..4 (or the saved workspace of that number), Analytics, Setup, the palette, the hotkey list, the accounts and the layouts menu", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: prefs(true) });
  const mainText = () => desk.page.evaluate(() => document.querySelector("main").innerText.toUpperCase());
  // no saved workspace: Alt+1..4 are the four classic pages, as they always were
  await press(desk, "Alt+3");
  await desk.page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker page" });
  await press(desk, "Alt+1");
  await desk.page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("CROSS-DEPLOYER ARB"), { what: "the Edge Radar page" });
  await press(desk, "Alt+2");
  await desk.page.waitFor(() => /PAIRS/.test(document.querySelector("main").innerText.toUpperCase()) && !/CROSS-DEPLOYER ARB/.test(document.querySelector("main").innerText.toUpperCase()), { what: "the Pairs page" });
  await press(desk, "Alt+4");
  await desk.page.waitFor(() => /HIP-3 GUARD/.test(document.querySelector("main").innerText.toUpperCase()) && !/CROSS-DEPLOYER ARB/.test(document.querySelector("main").innerText.toUpperCase()), { what: "the Guard page" });
  // the pages have keys of their own too (given in the settings)
  await press(desk, keyOf("tab_radar"));
  await desk.page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("CROSS-DEPLOYER ARB"), { what: "the Radar page by its own key" });
  await press(desk, keyOf("tab_smart"));
  await desk.page.waitFor(() => document.querySelector("main").innerText.toUpperCase().includes("ORDER ENTRY"), { what: "the Smart Maker page by its own key" });
  // a number with no saved workspace and no classic page says so
  await desk.dismissToasts();
  await press(desk, "Alt+7");
  await desk.page.waitFor(() => /no saved workspace 7/i.test(document.body.innerText), { what: "the reason" });
  // Analytics
  await press(desk, "Alt+A");
  await desk.page.waitFor(() => /^analytics/i.test(document.querySelector('[data-bottom-panel] [role="tab"][aria-selected="true"]')?.textContent.trim() ?? ""), { what: "the Analytics tab" });
  // the palette, the hotkey list, Setup
  await press(desk, "Ctrl+K");
  await desk.page.waitFor(() => Boolean(document.querySelector('input[placeholder*="markets or type a command"]')), { what: "the palette" });
  await press(desk, "Ctrl+K");
  await desk.page.waitFor(() => !document.querySelector('input[placeholder*="markets or type a command"]'), { what: "the palette closed by its key" });
  await press(desk, "?");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-help]")), { what: "the list" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-hotkey-help]"), { what: "the list closed" });
  await press(desk, "Ctrl+,");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup by its key" });
  // behind Setup the navigation keys are silent (the palette and Esc are not)
  await press(desk, "Alt+1");
  assert.equal(await desk.exists("[data-setup]"), true);
  await press(desk, "Ctrl+K");
  await desk.page.waitFor(() => Boolean(document.querySelector('input[placeholder*="markets or type a command"]')), { what: "the palette over Setup" });
  await desk.key("Escape");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  // the layouts menu and the accounts: one saved account in the sandbox, so Ctrl+Alt+1 says it is the active one
  await press(desk, "Alt+L");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")), { what: "the layouts menu" });
  await press(desk, "Alt+L");
  await desk.page.waitFor(() => !document.querySelector("[data-layouts-menu]"), { what: "the layouts menu closed by its key" });
  await desk.dismissToasts();
  await press(desk, "Ctrl+Alt+5");
  await desk.page.waitFor(() => /no saved account 5/i.test(document.body.innerText), { what: "the account's reason" });
  // Alt+P: the sandbox has no pop-out windows and says so
  await desk.dismissToasts();
  await press(desk, "Alt+P");
  await desk.page.waitFor(() => /pop-out windows need the desk/i.test(document.body.innerText), { what: "the sandbox's words" });
  assert.ok((await mainText()).length > 0);
  assert.deepEqual(desk.page.errors, []);
});
