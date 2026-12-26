// The new desk of v1.3 (src/deskShell.ts and what stands on it): its saved settings read leniently, the keys of its modes and
// drawers (no key of v1.2.3 moved, none taken twice), its layouts, the first start's three answers, the ticket's one line of
// cost, and the palette's rule for a market order while the execution hotkeys are off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCommands } from "../src/commands.ts";
import { currentDesk, DEFAULT_DESK, DESK_MODES, DRAWERS, deskActionOf, firstPlan, parseDesk, setDefaultShell, shellSeed } from "../src/deskShell.ts";
import { actionById, conflictsOf, defaultBindings } from "../src/hotkeyCatalog.ts";
import { costLineTitle, costMethod, costUsdText, marketConfirmRows, quickSizeLabel, quickSizeOf, ticketCost, typedPct } from "../src/leanTicket.ts";
import { DESK_LAYOUT_IDS, DESK_LAYOUT_NAMES, deskLayoutOfName, deskWorkspace, panelsOfKind, viewportClass } from "../src/workspaceTree.ts";
import { withDesk } from "./browser.mjs";

test("the desk's settings are read leniently: an unknown version or value is the default, and the default is the new desk on TRADING", () => {
  assert.equal(DEFAULT_DESK.shell, "modes");
  assert.equal(DEFAULT_DESK.mode, "trading");
  assert.equal(DEFAULT_DESK.review, "analytics", "REVIEW opens on Results");
  assert.equal(DEFAULT_DESK.urgency, "normal");
  assert.equal(DEFAULT_DESK.signals, false, "OBI, VPIN and the reference quotes are behind the Signals switch");
  assert.deepEqual(parseDesk(undefined), DEFAULT_DESK);
  assert.deepEqual(parseDesk({ v: 99, shell: "classic" }), DEFAULT_DESK);
  const read = parseDesk({ v: 1, shell: "classic", mode: "review", review: "replay", automation: "nonsense", signals: true, asked: true, style: "scalp", markets: "hip3", bots: true, urgency: "urgent" });
  assert.equal(read.shell, "classic");
  assert.equal(read.mode, "review");
  assert.equal(read.review, "replay");
  assert.equal(read.automation, DEFAULT_DESK.automation, "a page this build does not know is the default one");
  assert.equal(read.signals, true);
  assert.equal(read.asked, true);
  assert.equal(read.style, "scalp");
  assert.equal(read.markets, "hip3");
  assert.equal(read.bots, true);
  assert.equal(read.urgency, "urgent");
  assert.equal(parseDesk({ v: 1, shell: "tiles", urgency: "panic" }).shell, "modes");
  assert.equal(parseDesk({ v: 1, urgency: "panic" }).urgency, "normal");
});

test("the ticket's quick sizes: $100, $500 and $1k until one is kept; a saved row that cannot be used is the default one", () => {
  assert.deepEqual(DEFAULT_DESK.sizes, [100, 500, 1000]);
  assert.deepEqual(parseDesk({ v: 1 }).sizes, [100, 500, 1000]);
  assert.deepEqual(parseDesk({ v: 1, sizes: [250, 2500, 10000] }).sizes, [250, 2500, 10000]);
  // two sizes, a size under the exchange's $10, a word, a size nobody trades: the row of the default desk
  for (const bad of [[100, 500], [5, 500, 1000], [100, "500", 1000], [100, 500, 1e9], [100, 500, NaN], "100,500,1000", null]) assert.deepEqual(parseDesk({ v: 1, sizes: bad }).sizes, [100, 500, 1000]);
  assert.deepEqual(["$100", "$500", "$1k", "$2.5k", "$25k", "$1.5m", "$12.5"], [100, 500, 1000, 2500, 25000, 1_500_000, 12.5].map(quickSizeLabel));
  // what a right click may keep: the size typed, when it is a size
  assert.equal(quickSizeOf("1000", 10, 10_000_000), 1000);
  assert.equal(quickSizeOf("1,250.50", 10, 10_000_000), 1250.5);
  assert.equal(quickSizeOf("", 10, 10_000_000), null);
  assert.equal(quickSizeOf("5", 10, 10_000_000), null);
  assert.equal(quickSizeOf("abc", 10, 10_000_000), null);
});

test("the keys of the modes, the focus mode and the drawers: free keys, no key of 1.2.3 moved, no conflict", () => {
  const bindings = defaultBindings();
  const expected = { mode_trading: "F2", mode_review: "F3", mode_automation: "F4", focus_mode: "F9", drawer_markets: "Alt+M", drawer_xray: "Alt+X", drawer_dossier: "Alt+W", drawer_top: "Alt+T", drawer_pulse: "Alt+U", drawer_news: "Alt+N" };
  for (const [id, key] of Object.entries(expected)) {
    const spec = actionById(id);
    assert.ok(spec, `${id} is in the catalogue`);
    assert.equal(spec.default, key, id);
    assert.equal(spec.gate, "free", `${id} sends nothing: it needs no switch`);
    assert.equal(bindings[id], key);
  }
  assert.equal(conflictsOf(bindings).size, 0, "no default key is taken twice");
  // the keys the desk had in 1.2.3 are where they were
  for (const [id, key] of Object.entries({ palette: "Ctrl+K", cancel_all: "Ctrl+Shift+X", buy_market: "Ctrl+Shift+B", sell_market: "Ctrl+Shift+S" })) assert.equal(bindings[id], key, id);
  for (const mode of DESK_MODES) assert.deepEqual(deskActionOf(mode.action), { mode: mode.id });
  for (const drawer of DRAWERS) assert.deepEqual(deskActionOf(drawer.action), { drawer: drawer.id });
  assert.deepEqual(deskActionOf("focus_mode"), { focus: true });
  assert.equal(deskActionOf("cancel_all"), null);
});

test("the layouts of TRADING: chart, book, ticket and the strip (CLEAN: the chart and the ticket alone); the list of markets is the top bar's, not a panel", () => {
  assert.deepEqual([...DESK_LAYOUT_IDS], ["standard", "clean", "scalper", "orderflow"]);
  for (const id of DESK_LAYOUT_IDS) {
    // the window's class is its height's: 720 and 768 are compact, 900 regular, 1080 large
    for (const height of [900, 1080, 720]) {
      const ws = deskWorkspace(id, viewportClass(height));
      // v1.3.1: CLEAN is the chart and the order form alone; the book and the strip are in the Panels menu
      for (const kind of ["chart", "dom", "order", "positions"]) assert.equal(panelsOfKind(ws, kind).length, id === "clean" && (kind === "dom" || kind === "positions") ? 0 : 1, `${id} at ${height}: ${kind}`);
      if (id === "clean") assert.deepEqual(Object.keys(ws.panels).sort(), ["chart", "order"], `clean at ${height}: two panels`);
      assert.equal(panelsOfKind(ws, "markets").length, 0, `${id}: no markets panel`);
    }
    assert.equal(deskLayoutOfName(DESK_LAYOUT_NAMES[id]), id);
  }
  assert.equal(deskLayoutOfName("Clean"), null, "a preset of the classic bar is not a layout of the new desk");
});

test("the first start: three answers choose the layout and the urgency; skipped is the plain desk", () => {
  assert.deepEqual(firstPlan(null), { layout: "standard", urgency: "normal" });
  assert.deepEqual(firstPlan({ markets: "both", style: "scalp", bots: false }), { layout: "scalper", urgency: "urgent" });
  assert.deepEqual(firstPlan({ markets: "perps", style: "intraday", bots: true }), { layout: "standard", urgency: "normal" });
  assert.deepEqual(firstPlan({ markets: "hip3", style: "swing", bots: false }), { layout: "clean", urgency: "passive" });
});

test("the address names the desk for the sandbox (and for the tests of 1.2.3's screens), where the browser has no choice of its own", () => {
  assert.equal(shellSeed("?seed=42&desk=classic"), "classic");
  assert.equal(shellSeed("?desk=modes"), "modes");
  assert.equal(shellSeed("?desk=tiles"), null);
  assert.equal(shellSeed("?seed=42"), null);
  // the named desk is a default, written nowhere: nothing saved reads as it, and a saved choice wins over it
  assert.equal(currentDesk().shell, "modes");
  setDefaultShell("classic");
  assert.equal(currentDesk().shell, "classic");
  assert.equal(currentDesk(), currentDesk(), "the same object until something changes: a hook is handed it");
  assert.equal(parseDesk({ v: 1, shell: "modes" }, currentDesk()).shell, "modes", "a choice already saved is the browser's own");
  assert.equal(parseDesk({ v: 1, signals: true }, currentDesk()).shell, "classic", "a section that says nothing of the desk leaves the default");
  setDefaultShell("modes");
  assert.equal(currentDesk(), DEFAULT_DESK);
  // the test driver: the sandbox's desk pages open on the classic desk unless the address or the test says otherwise
  assert.equal(withDesk("http://127.0.0.1:1/?seed=42&labs=1"), "http://127.0.0.1:1/?seed=42&labs=1&desk=classic");
  assert.equal(withDesk("http://127.0.0.1:1/?seed=42", "modes"), "http://127.0.0.1:1/?seed=42&desk=modes");
  assert.equal(withDesk("http://127.0.0.1:1/?seed=42&desk=modes"), "http://127.0.0.1:1/?seed=42&desk=modes");
  assert.equal(withDesk("http://127.0.0.1:1/demo/#connect-wallet"), "http://127.0.0.1:1/demo/?desk=classic#connect-wallet");
  assert.equal(withDesk("http://127.0.0.1:1/"), "http://127.0.0.1:1/", "the root with no seed is the website's page or a real desk");
  assert.equal(withDesk("http://127.0.0.1:1/check.html"), "http://127.0.0.1:1/check.html");
});

const RATES = { takerBps: 4.5, makerBps: 1.5, builderBps: 0.5 };
const BOOK = { mid: 100, maker_px: 99.99, sweep_vwap: 100.03 };

test("the ticket's line of cost is the cost module's: fees by the builder rule and the price against the mid", () => {
  assert.equal(costMethod("maker"), "maker");
  assert.equal(costMethod("taker"), "taker");
  // a taker buy of 10 coins swept at 100.03 against a mid of 100: fees 4.5 bps of 1000.3, the price 0.30
  const taker = ticketCost({ method: "taker", isBuy: true, size: 10, usd: 1000, rates: RATES, book: BOOK });
  assert.ok(Math.abs(taker.feesUsd - 1000.3 * 0.00045) < 1e-9);
  assert.ok(Math.abs(taker.priceUsd - 0.3) < 1e-9);
  assert.ok(Math.abs(taker.usd - (1000.3 * 0.00045 + 0.3)) < 1e-9);
  assert.equal(taker.kerfBps, 0, "a market order of the person's own carries no KERF fee");
  // the Smart Maker resting a tick under the mid: the maker rate on 999.9, no KERF fee, and the price is in its favour
  const maker = ticketCost({ method: "maker", isBuy: true, size: 10, usd: 1000, rates: RATES, book: BOOK });
  assert.ok(Math.abs(maker.feesUsd - 999.9 * 0.00015) < 1e-9);
  assert.ok(Math.abs(maker.priceUsd + 0.1) < 1e-9);
  assert.equal(maker.kerfBps, 0);
  assert.ok(maker.usd < taker.usd);
  // a sell mirrors the price
  const sell = ticketCost({ method: "taker", isBuy: false, size: 10, usd: 1000, rates: RATES, book: { mid: 100, maker_px: 100.01, sweep_vwap: 99.97 } });
  assert.ok(Math.abs(sell.priceUsd - 0.3) < 1e-9);
  // no book yet: the fees alone, and the line says the price is to come
  const blind = ticketCost({ method: "maker", isBuy: true, size: 10, usd: 1000, rates: RATES, book: null });
  assert.equal(blind.priceUsd, null);
  assert.ok(Math.abs(blind.usd - 0.15) < 1e-9);
  assert.match(costLineTitle(blind, "maker"), /once the book is read/);
  // nothing honest to say without a size or without rates
  assert.equal(ticketCost({ method: "maker", isBuy: true, size: 0, usd: 0, rates: RATES, book: BOOK }), null);
  assert.equal(ticketCost({ method: "maker", isBuy: true, size: 10, usd: 1000, rates: null, book: BOOK }), null);
  assert.match(costLineTitle(taker, "taker"), /no KERF fee/);
  assert.match(costLineTitle(maker, "maker"), /no KERF fee/);
  assert.equal(costUsdText(0.2), "$0.20");
  assert.equal(costUsdText(0.0123), "$0.012");
  assert.equal(costUsdText(-0.1), "-$0.10");
  assert.equal(costUsdText(0), "$0.00");
});

test("a percent of the size field is 0 < p <= 100", () => {
  assert.equal(typedPct("25"), 25);
  assert.equal(typedPct("100"), 100);
  assert.equal(typedPct("0"), null);
  assert.equal(typedPct("101"), null);
  assert.equal(typedPct(""), null);
  assert.equal(typedPct("abc"), null);
});

const palette = (extra = {}) => ({
  popout: null,
  sandbox: false,
  coin: "BTC",
  name: "BTC",
  spot: false,
  hasPosition: false,
  openPositions: 0,
  oneClick: false,
  execHotkeys: false,
  sound: true,
  chartLayout: "1",
  chartMode: "candles",
  interval: "1m",
  domView: "book",
  bottomTab: "positions",
  bottomHeight: "standard",
  accounts: [],
  account: null,
  workspaces: [],
  panels: [],
  flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: false, adaptive: false },
  rulesPaused: false,
  awake: { on: false, display: false, active: false, method: null, error: null },
  ...extra,
});
const act = new Proxy({}, { get: () => () => Promise.resolve() });

test("the palette's Buy / Sell Market ask first while the execution hotkeys are off, and send at once while they are on", () => {
  const off = buildCommands(palette({ execHotkeys: false }), act);
  assert.deepEqual(off.find((e) => e.id === "order:market:buy").confirm, { kind: "market", isBuy: true });
  assert.deepEqual(off.find((e) => e.id === "order:market:sell").confirm, { kind: "market", isBuy: false });
  const on = buildCommands(palette({ execHotkeys: true }), act);
  assert.equal(on.find((e) => e.id === "order:market:buy").confirm, undefined);
  assert.equal(on.find((e) => e.id === "order:market:sell").confirm, undefined);
  // nothing else of the palette asks: the safety rows (CANCEL ALL, FLATTEN ALL) keep their own rules
  assert.deepEqual(off.filter((e) => e.confirm).map((e) => e.id).sort(), ["order:market:buy", "order:market:sell"]);
  const rows = marketConfirmRows({ name: "BTC", isBuy: true, size: 0.0164, szDecimals: 5, usd: 1000, cost: ticketCost({ method: "taker", isBuy: true, size: 10, usd: 1000, rates: RATES, book: BOOK }), reduceOnly: false, live: false });
  assert.deepEqual(rows.map(([label]) => label), ["Side", "Size", "Method", "Cost", "Goes to"]);
  assert.equal(rows[0][1], "Buy");
  assert.equal(rows[1][1], "0.01640 BTC · $1,000");
  assert.match(rows[2][1], /^Market: right now, at the best prices of the book, within the slippage cap$/);
  assert.match(rows[3][1], /^~\$0\.75 · 7\.5 bps \(fees \$0\.45, price \$0\.30\)$/);
  assert.match(rows[4][1], /^PAPER/);
  assert.match(marketConfirmRows({ name: "BTC", isBuy: false, size: null, szDecimals: 5, usd: 50, cost: null, reduceOnly: true, live: true })[0][1], /Sell · reduce-only/);
});

test("the palette lists the modes, and on the new desk the focus mode, the drawers and the desk's layouts", () => {
  const none = buildCommands(palette(), act);
  assert.equal(none.find((e) => e.id === "mode:review"), undefined, "a window that is not the desk has no modes");
  const desk = { shell: "modes", mode: "trading", focus: false, layout: "standard", density: "comfortable" };
  const modes = buildCommands(palette({ desk }), act);
  for (const id of ["mode:trading", "mode:review", "mode:automation", "mode:focus", "drawer:markets", "drawer:xray", "drawer:dossier", "drawer:top", "drawer:pulse", "desk:layout:standard", "desk:layout:scalper", "desk:classic", "desk:density"]) assert.ok(modes.find((e) => e.id === id), id);
  // v1.3.1: every panel has its head all the time, so there is no mode to arrange them in and no command for one
  assert.equal(modes.find((e) => e.id === "desk:arrange"), undefined, "Arrange panels is gone");
  assert.equal(modes.find((e) => e.id === "mode:review").keys, "F3");
  assert.equal(modes.find((e) => e.id === "desk:density").label, "Density: Compact");
  assert.equal(buildCommands(palette({ desk, labs: false }), act).find((e) => e.id === "drawer:news"), undefined, "News is a Labs module");
  const classic = buildCommands(palette({ desk: { ...desk, shell: "classic" } }), act);
  assert.ok(classic.find((e) => e.id === "mode:trading"), "a mode key brings the new desk back from the classic one");
  assert.equal(classic.find((e) => e.id === "mode:focus"), undefined);
  assert.equal(classic.find((e) => e.id === "desk:layout:clean"), undefined);
});
