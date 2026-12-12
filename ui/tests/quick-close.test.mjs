// The position's quick buttons without a browser (src/quickClose.ts): the way the quick 25% and 50% close goes, the request
// each way sends, the words of the tooltips, the toast of a key, the parse and the line of the breakeven preview, and the
// quick closes as hotkeys and palette rows. Run: node --test tests/quick-close.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCommands } from "../src/commands.ts";
import { actionById, defaultBindings, bindingProblem, parseCombo } from "../src/hotkeyCatalog.ts";
import { gateKey } from "../src/hotkeys.ts";
import { PREVIEW_TTL_MS, QUICK_FRACTIONS, parsePreview, percentOf, previewFresh, previewLine, quickCloseNotice, quickCloseProblem, quickCloseRequest, quickCloseTitle, quickWayLabel, quickWayTitle } from "../src/quickClose.ts";

test("the quick shares are 25% and 50%: the whole position and 75% have their buttons in the table's share row already", () => {
  assert.deepEqual(QUICK_FRACTIONS, [0.25, 0.5]);
  assert.equal(percentOf(0.25), 25);
  assert.equal(percentOf(0.5), 50);
});

test("a Chase Exit is the default way: it sends the share to the chase-exit route; at market it is the reduce-only close route", () => {
  assert.deepEqual(quickCloseRequest("chase", "BTC", 0.25), { path: "/api/positions/chase-exit", body: { coin: "BTC", fraction: 0.25 } });
  assert.deepEqual(quickCloseRequest("market", "BTC", 0.5), { path: "/api/positions/close", body: { coin: "BTC", fraction: 0.5, maker: false } });
});

test("a Chase Exit closes a perp position: on a spot pair it is refused with the way out, at market it is fine", () => {
  assert.match(quickCloseProblem("chase", true), /Chase Exit closes a perp position.*switch the quick close to Market/);
  assert.equal(quickCloseProblem("chase", false), null);
  assert.equal(quickCloseProblem("market", true), null);
  assert.equal(quickCloseProblem("market", false), null);
});

test("the tooltips say how the close goes, whether it asks first, and where the way is chosen", () => {
  assert.match(quickCloseTitle("chase", 0.25, false), /^Close 25% passively: a reduce-only Smart Maker .* never goes to market\. It asks first\./);
  assert.match(quickCloseTitle("chase", 0.5, true), /1-click is unlocked: it goes at once/);
  assert.match(quickCloseTitle("market", 0.5, false), /^Close 50% at market: a reduce-only IOC\. It asks first\..*More popover of a position's row/);
  assert.equal(quickWayLabel("chase"), "25/50 Chase");
  assert.equal(quickWayLabel("market"), "25/50 Mkt");
  assert.match(quickWayTitle("chase"), /Click to make them market closes/);
  assert.match(quickWayTitle("market"), /Click to make them passive Chase Exits/);
});

test("the toast of a quick close by its key says the share and the way", () => {
  assert.equal(quickCloseNotice("BTC", 0.25, "chase", "12:00:01"), "BTC: quick close 25% as a Chase Exit (passive, reduce-only, never at market) · 12:00:01");
  assert.equal(quickCloseNotice("HYPE", 0.5, "market", "12:00:02"), "HYPE: quick close 50% at market (reduce-only IOC) · 12:00:02");
});

test("the breakeven preview is read as the core gives it, and an answer that is not one is nothing", () => {
  const raw = { coin: "BTC", entry_px: 60000, stop_px: 60042, buffer_bps: 7, round_trip_bps: 7.2, fee_tier: "VIP 1", ok: true, problem: null };
  assert.deepEqual(parsePreview(raw), { coin: "BTC", entry_px: 60000, stop_px: 60042, buffer_bps: 7, round_trip_bps: 7.2, fee_tier: "VIP 1", ok: true, problem: null });
  // an older core's answer has no round trip and no tier
  assert.deepEqual(parsePreview({ coin: "BTC", entry_px: 60000, stop_px: 60042, buffer_bps: 7 }), { coin: "BTC", entry_px: 60000, stop_px: 60042, buffer_bps: 7, round_trip_bps: null, fee_tier: null, ok: true, problem: null });
  for (const bad of [null, undefined, "x", 5, {}, { coin: "BTC" }, { coin: "BTC", entry_px: "60000", stop_px: 1 }, { entry_px: 1, stop_px: 1 }]) assert.equal(parsePreview(bad), null, JSON.stringify(bad));
});

test("the BE tooltip says where the stop goes and what the round trip costs at the account's tier; a refusal says why", () => {
  const px = (value) => value.toFixed(0);
  const ok = parsePreview({ coin: "BTC", entry_px: 60000, stop_px: 60042, buffer_bps: 7, round_trip_bps: 7.24, fee_tier: "VIP 1", ok: true, problem: null });
  assert.equal(previewLine(ok, px), "stop to 60042 (entry 60000, round trip 7.2 bps at VIP 1)");
  // without the round trip the buffer is what there is to say
  const old = parsePreview({ coin: "BTC", entry_px: 60000, stop_px: 60042, buffer_bps: 7 });
  assert.equal(previewLine(old, px), "stop to 60042 (entry 60000, 7.0 bps beyond the entry)");
  const no = parsePreview({ coin: "BTC", entry_px: 60000, stop_px: 60042, buffer_bps: 7, ok: false, problem: "no position on BTC" });
  assert.equal(previewLine(no, px), "BE is not possible now: no position on BTC");
});

test("a preview is trusted for a few seconds and asked again after that", () => {
  assert.equal(PREVIEW_TTL_MS, 5000);
  assert.equal(previewFresh(1000, 1000), true);
  assert.equal(previewFresh(1000, 5999), true);
  assert.equal(previewFresh(1000, 6000), false);
  // a clock that went back is not a fresh preview
  assert.equal(previewFresh(5000, 1000), false);
});

test("the quick closes are rebindable hotkeys with defaults of their own, and need a position on a fresh market like the other closes", () => {
  const defaults = defaultBindings();
  assert.equal(defaults.quick_close_25, "Ctrl+Alt+A");
  assert.equal(defaults.quick_close_50, "Ctrl+Alt+D");
  for (const id of ["quick_close_25", "quick_close_50"]) {
    const action = actionById(id);
    assert.equal(action.group, "Positions");
    assert.equal(action.sends, true, "it sends an order: a bare letter would trade from a stray touch");
    assert.deepEqual([...action.needs], ["market", "fresh", "position"]);
    assert.equal(bindingProblem(action, parseCombo("Q")), "Q alone would trade from a stray touch: add Shift, Ctrl, Alt or Cmd");
    assert.equal(bindingProblem(action, parseCombo(defaults[id])), null);
  }
  const context = { enabled: true, overlayOpen: false, coin: "BTC", stale: false, sizeUsd: 0, hasPosition: true };
  const press = (id, extra = {}) => gateKey(actionById(id), { key: "A", shiftKey: true, ctrlKey: false, altKey: true, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false }, { ...context, ...extra });
  assert.deepEqual(press("quick_close_25"), { id: "quick_close_25" });
  assert.deepEqual(press("quick_close_50", { hasPosition: false }), { id: "quick_close_50", blocked: "no position on BTC" });
  assert.deepEqual(press("quick_close_25", { stale: true }), { id: "quick_close_25", blocked: "stale market data" });
  // with the execution hotkeys switched off the key stays silent
  assert.equal(press("quick_close_25", { enabled: false }), null);
});

const state = (extra = {}) => ({
  popout: null,
  sandbox: false,
  coin: "BTC",
  name: "BTC",
  spot: false,
  hasPosition: true,
  openPositions: 1,
  oneClick: false,
  execHotkeys: true,
  sound: true,
  chartLayout: "1",
  chartMode: "pulse",
  interval: "1m",
  domView: "book",
  bottomTab: "log",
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

function recorder() {
  const calls = [];
  const act = new Proxy({}, { get: (_, name) => (...args) => (calls.push([name, ...args]), Promise.resolve()) });
  return { act, calls };
}

test("the palette lists the quick closes of the market's position with the key they have and the way they go", () => {
  const { act, calls } = recorder();
  const rows = buildCommands(state(), act);
  const row25 = rows.find((entry) => entry.id === "quick-close:25");
  const row50 = rows.find((entry) => entry.id === "quick-close:50");
  assert.equal(row25.label, "Quick close 25% of BTC");
  assert.equal(row25.keys, "Ctrl+Alt+A");
  assert.equal(row50.keys, "Ctrl+Alt+D");
  assert.equal(row25.hint, "passive Chase Exit, reduce-only");
  assert.equal(row25.disabled, undefined);
  row50.run();
  assert.deepEqual(calls.at(-1), ["action", "quick_close_50"]);
  // at market the hint says so, and a spot pair is only refused when the way is a Chase Exit
  const market = buildCommands(state({ quickWay: "market" }), act);
  assert.equal(market.find((entry) => entry.id === "quick-close:25").hint, "market IOC, reduce-only");
  const spot = buildCommands(state({ spot: true }), act);
  assert.match(spot.find((entry) => entry.id === "quick-close:25").disabled, /Chase Exit closes a perp position/);
  assert.equal(buildCommands(state({ spot: true, quickWay: "market" }), act).find((entry) => entry.id === "quick-close:25").disabled, undefined);
  // no position, no row
  assert.equal(buildCommands(state({ hasPosition: false }), act).some((entry) => entry.id.startsWith("quick-close:")), false);
  // BE and Flip are the rows they always were: the muscle-memory set is complete in the palette
  for (const id of ["stop-to-be", "reverse", "quick-close:25", "quick-close:50"]) assert.ok(rows.some((entry) => entry.id === id), id);
  assert.match(rows.find((entry) => entry.id === "reverse").keywords, /flip/);
});
