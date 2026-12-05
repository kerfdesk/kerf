// Crosshair Sync without a browser (src/chartSync.ts): when the time line is shared, the time a pointer stands on, when a
// move is worth telling the others, the registry of the charts on screen, and the toolbar's switch as a hotkey and a palette
// row. Run: node --test tests/chart-sync.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCommands } from "../src/commands.ts";
import { actionById, bindingProblem, defaultBindings, parseCombo } from "../src/hotkeyCatalog.ts";
import { chartSyncPref, chartsOnScreen, clearSync, publishSync, registerSync, syncActive, syncMoved, syncTimeOf, syncTitle, syncWanted, toggleSync, toggledChoice } from "../src/chartSync.ts";

test("the line is shared while the switch is on and there is another chart to share it with: no work at all with one chart", () => {
  assert.equal(syncActive("on", 2), true);
  assert.equal(syncActive("on", 4), true);
  assert.equal(syncActive("on", 1), false, "one chart has nobody to tell");
  assert.equal(syncActive("on", 0), false);
  assert.equal(syncActive("off", 4), false);
  assert.equal(toggledChoice("on"), "off");
  assert.equal(toggledChoice("off"), "on");
});

test("the button's tooltip says what the switch does now, and why there is nothing to click with one chart", () => {
  assert.equal(syncTitle("on", 1), "Crosshair Sync needs two charts or more");
  assert.match(syncTitle("on", 2), /follows the pointer on the other 1 chart\. Click to turn it off\.$/);
  assert.match(syncTitle("on", 4), /on the other 3 charts\./);
  assert.match(syncTitle("off", 4), /each chart has its own crosshair\. Click to turn it on\.$/);
});

const candles = (n, interval = 60_000, start = 1_000_000) => Array.from({ length: n }, (_, i) => ({ t: start + i * interval }));

test("the time under a pointer is read off the chart's own candles, fractionally between two and beyond the ends", () => {
  const list = candles(5);
  assert.equal(syncTimeOf(list, 60_000, 0), 1_000_000);
  assert.equal(syncTimeOf(list, 60_000, 2), 1_120_000);
  assert.equal(syncTimeOf(list, 60_000, 2.5), 1_150_000, "half way between two candles");
  assert.equal(syncTimeOf(list, 60_000, 4), 1_240_000);
  assert.equal(syncTimeOf(list, 60_000, 5.5), 1_240_000 + 1.5 * 60_000, "past the newest candle, one candle per step");
  assert.equal(syncTimeOf(list, 60_000, -2), 1_000_000 - 120_000, "before the first one");
  assert.equal(syncTimeOf(list, 60_000, null), null, "the pointer is away");
  assert.equal(syncTimeOf([], 60_000, 1), null, "no candles");
  assert.equal(syncTimeOf(list, 60_000, Number.NaN), null);
  assert.equal(syncTimeOf(list, 0, 1), null);
  // a gap in the candles (a quiet market): the time follows the candles, not the interval
  const gap = [{ t: 0 }, { t: 60_000 }, { t: 600_000 }];
  assert.equal(syncTimeOf(gap, 60_000, 1.5), 330_000);
});

test("a move is told to the others only when it is worth a pixel: a still pointer says nothing", () => {
  // 60 s candles, 10 px each: a pixel is 6 s
  assert.equal(syncMoved(1_000_000, 1_000_000, 60_000, 0.1), false);
  assert.equal(syncMoved(1_000_000, 1_003_000, 60_000, 0.1), false, "half a pixel");
  assert.equal(syncMoved(1_000_000, 1_006_000, 60_000, 0.1), true, "a pixel");
  assert.equal(syncMoved(null, null, 60_000, 0.1), false, "away and still away");
  assert.equal(syncMoved(null, 1_000_000, 60_000, 0.1), true, "the pointer came");
  assert.equal(syncMoved(1_000_000, null, 60_000, 0.1), true, "the pointer left");
});

test("the charts register, are counted, and the one under the pointer tells every other one; leaving takes the line away", () => {
  const told = { a: [], b: [], c: [] };
  const make = (name) => ({ setSyncTime: (time) => told[name].push(time) });
  const a = make("a");
  const b = make("b");
  const c = make("c");
  const before = chartsOnScreen();
  const offA = registerSync(a);
  // one chart: nobody to tell
  publishSync(a, 5);
  assert.deepEqual(told.a, []);
  const offB = registerSync(b);
  const offC = registerSync(c);
  assert.equal(chartsOnScreen(), before + 3);
  publishSync(a, 1_234);
  assert.deepEqual(told, { a: [], b: [1_234], c: [1_234] }, "everyone but the sender");
  publishSync(b, null);
  assert.deepEqual(told, { a: [null], b: [1_234], c: [1_234, null] });
  clearSync();
  assert.deepEqual([told.a.at(-1), told.b.at(-1), told.c.at(-1)], [null, null, null], "the switch went off: every chart lets go");
  // a chart that is gone is not told
  offC();
  publishSync(a, 7);
  assert.equal(told.c.includes(7), false);
  assert.equal(told.b.at(-1), 7);
  offB();
  offA();
  assert.equal(chartsOnScreen(), before);
});

test("the switch is on by default, turns over with the toolbar button, and is the one thing syncWanted asks with the chart count", () => {
  assert.equal(chartSyncPref.get(), "on");
  const offA = registerSync({ setSyncTime() {} });
  const offB = registerSync({ setSyncTime() {} });
  assert.equal(syncWanted(), true);
  assert.equal(toggleSync(), "off");
  assert.equal(syncWanted(), false);
  assert.equal(toggleSync(), "on");
  assert.equal(syncWanted(), true);
  offB();
  assert.equal(syncWanted(), false, "one chart left: nothing to share");
  offA();
});

test("Crosshair Sync is a rebindable chart hotkey that needs nothing from the desk, with a default of its own", () => {
  const action = actionById("toggle_sync");
  assert.equal(action.group, "Chart");
  assert.equal(action.gate, "free");
  assert.equal(action.sends, false);
  assert.equal(defaultBindings().toggle_sync, "Alt+Y");
  assert.equal(bindingProblem(action, parseCombo("Alt+Y")), null);
});

const state = (extra = {}) => ({
  popout: null,
  sandbox: false,
  coin: "BTC",
  name: "BTC",
  spot: false,
  hasPosition: false,
  openPositions: 0,
  oneClick: false,
  execHotkeys: true,
  sound: true,
  chartLayout: "2",
  chartMode: "candles",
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

test("the palette has a Crosshair Sync row that says which way it goes, with its key, and what to do with one chart", () => {
  const calls = [];
  const act = new Proxy({}, { get: (_, name) => (...args) => (calls.push([name, ...args]), Promise.resolve()) });
  const on = buildCommands(state({ sync: { on: true, charts: 2 } }), act).find((entry) => entry.id === "chart:sync");
  assert.equal(on.label, "Turn Crosshair Sync off");
  assert.equal(on.keys, "Alt+Y");
  assert.match(on.hint, /^now on/);
  on.run();
  assert.deepEqual(calls.at(-1), ["action", "toggle_sync"]);
  const off = buildCommands(state({ sync: { on: false, charts: 4 } }), act).find((entry) => entry.id === "chart:sync");
  assert.equal(off.label, "Turn Crosshair Sync on");
  assert.equal(off.hint, "now off");
  assert.equal(buildCommands(state({ sync: { on: true, charts: 1 } }), act).find((entry) => entry.id === "chart:sync").hint, "needs two charts or more");
  // a palette that was not told about the charts lists no such row
  assert.equal(buildCommands(state(), act).some((entry) => entry.id === "chart:sync"), false);
});
