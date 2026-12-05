// Cockpit modes: the three presets are layouts, a layout saved on top of one keeps working, and what a
// mode changes about the chrome is plain numbers and flags. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODES, NORMAL_CHART_PX, SMALL_CHART_PX, afterClick, chartBasePx, domExtra, domExtraPx, isCockpitChoice, keepsQuickSize, modeOf, showsFlowStrip, showsPerpPulse } from "../src/cockpit.ts";
import { applyLayout, captureLayout, readLayout } from "../src/layouts.ts";

const setters = () => {
  const calls = [];
  const rec = (name) => (value) => calls.push([name, value]);
  return {
    calls,
    set: {
      tab: rec("tab"),
      selectMarket: rec("selectMarket"),
      chartMode: rec("chartMode"),
      chartLayout: rec("chartLayout"),
      interval: rec("interval"),
      cells: rec("cells"),
      flow: rec("flow"),
      cockpit: rec("cockpit"),
      bottomTab: rec("bottomTab"),
      bottomHeight: rec("bottomHeight"),
      marketTab: rec("marketTab"),
      favorites: rec("favorites"),
      domView: rec("domView"),
    },
  };
};

const view = (patch = {}) => ({ tab: "radar", coin: "BTC", chartMode: "pulse", chartLayout: "2", interval: "5m", cells: [{ coin: "ETH", interval: "15m" }], bottomTab: "log", bottomHeight: "tall", marketTab: "crypto", favorites: true, domView: "tape", ...patch });

test("there are three modes in the order of the switch, each a version 1 layout that the page reads back whole", () => {
  assert.deepEqual(MODES.map((m) => m.id), ["clean", "scalper", "orderflow"]);
  assert.deepEqual(MODES.map((m) => m.label), ["Clean", "Scalper", "Orderflow"]);
  for (const mode of MODES) {
    const read = readLayout(mode.layout);
    assert.equal(read.ok, true, mode.id);
    assert.equal(read.layout.cockpit, mode.id, "the layout names its mode");
    assert.equal(read.layout.tab, "smart", `${mode.id}: the Smart Maker tab holds the order entry and the chart`);
    assert.equal(read.layout.charts.mode, "candles");
    assert.equal(read.layout.charts.layout, "1", "one chart");
    assert.ok(mode.hint.length > 20, mode.id);
  }
  assert.equal(modeOf("scalper").layout.dom.view, "dom");
  assert.equal(modeOf("clean").layout.dom.view, "book");
  assert.equal(modeOf("clean").layout.bottom.tab, "positions");
  assert.equal(modeOf("scalper").layout.bottom.tab, "orders");
});

test("ORDERFLOW switches the Footprint, VPVR and CVD on; the other two switch every flow view off", () => {
  assert.equal(modeOf("orderflow").layout.charts.flow, "cvd,footprint,vpvr");
  assert.equal(modeOf("clean").layout.charts.flow, "");
  assert.equal(modeOf("scalper").layout.charts.flow, "");
});

test("applying a mode sets the page through the same setters as a saved layout and names its mode; the market is left as it is", () => {
  const { calls, set } = setters();
  const done = applyLayout(modeOf("orderflow").layout, set, () => true);
  assert.equal(done.ok, true);
  assert.deepEqual(calls.map((c) => c[0]), ["tab", "chartMode", "chartLayout", "flow", "bottomTab", "bottomHeight", "domView", "cockpit"]);
  assert.deepEqual(calls.find((c) => c[0] === "cockpit"), ["cockpit", "orderflow"]);
  assert.deepEqual(calls.find((c) => c[0] === "flow"), ["flow", "cvd,footprint,vpvr"]);
  assert.ok(!calls.some((c) => c[0] === "selectMarket" || c[0] === "marketTab" || c[0] === "cells" || c[0] === "interval"), "the market, the market list, the other charts and the timeframe stay");
  assert.ok(done.applied.includes("cockpit mode"));
});

test("a layout saved on top of a mode keeps the mode and its flow views; applied again, it puts the page back in that mode", () => {
  const saved = captureLayout(view({ cockpit: "orderflow", flow: "cvd,vpvr,bogus", tab: "smart", chartLayout: "1" }));
  assert.equal(saved.cockpit, "orderflow");
  assert.equal(saved.charts.flow, "cvd,vpvr", "only flow views the page knows are kept");
  const { calls, set } = setters();
  applyLayout(JSON.parse(JSON.stringify(saved)), set, () => true);
  assert.deepEqual(calls.find((c) => c[0] === "cockpit"), ["cockpit", "orderflow"]);
  assert.deepEqual(calls.find((c) => c[0] === "flow"), ["flow", "cvd,vpvr"]);
});

test("a layout that names no mode leaves the mode; a layout of today (no flow, no mode) is as small as it was", () => {
  const plain = captureLayout(view());
  assert.equal("cockpit" in plain, false);
  assert.equal("flow" in plain.charts, false);
  const { calls, set } = setters();
  applyLayout(plain, set, () => true);
  assert.deepEqual(calls.find((c) => c[0] === "cockpit"), ["cockpit", null], "applying the user's own layout puts the page out of the mode it was in");
  assert.ok(!calls.some((c) => c[0] === "flow"), "and leaves the flow views as they are");
  // an older page that does not know the setters applies the rest
  const none = applyLayout(plain, { ...set, cockpit: undefined, flow: undefined }, () => true);
  assert.equal(none.ok, true);
  // a name that is no mode is not read
  assert.equal(readLayout({ v: 1, cockpit: "turbo" }).layout.cockpit, undefined);
  assert.equal(readLayout({ v: 1, charts: { flow: 3 } }).layout.charts.flow, undefined);
});

test("the switch: a click on the active segment leaves the mode, a click on another moves to it", () => {
  assert.equal(afterClick("none", "clean"), "clean");
  assert.equal(afterClick("clean", "scalper"), "scalper");
  assert.equal(afterClick("scalper", "scalper"), null);
  assert.equal(isCockpitChoice("none"), true);
  assert.equal(isCockpitChoice("orderflow"), true);
  assert.equal(isCockpitChoice("turbo"), false);
});

test("what a mode does to the chrome: the chart's size, the strips and the section under the ladder", () => {
  assert.equal(chartBasePx("none", 1080), NORMAL_CHART_PX);
  assert.equal(chartBasePx("orderflow", 720), NORMAL_CHART_PX);
  assert.equal(chartBasePx("scalper", 1080), SMALL_CHART_PX, "a small chart");
  assert.ok(SMALL_CHART_PX < NORMAL_CHART_PX);
  assert.equal(chartBasePx("clean", 720), 260);
  assert.equal(chartBasePx("clean", 864), 311);
  assert.equal(chartBasePx("clean", 1080), 389);
  assert.equal(chartBasePx("clean", 4000), 420);
  assert.ok(chartBasePx("clean", 720) > NORMAL_CHART_PX, "the chart is large in CLEAN");
  assert.deepEqual(["none", "clean", "scalper", "orderflow"].map(domExtra), [null, null, "tape", "xray"]);
  assert.deepEqual(["none", "clean"].map((m) => domExtraPx(m, 1080)), [0, 0]);
  assert.equal(domExtraPx("scalper", 720), 144);
  assert.equal(domExtraPx("orderflow", 1080), 216);
  assert.equal(domExtraPx("orderflow", 400), 132);
  assert.equal(domExtraPx("orderflow", 4000), 250);
  assert.deepEqual(["none", "clean", "scalper", "orderflow"].map(showsFlowStrip), [true, false, true, true]);
  assert.deepEqual(["none", "clean", "scalper", "orderflow"].map(showsPerpPulse), [true, false, false, true]);
  assert.deepEqual(["none", "clean", "scalper", "orderflow"].map(keepsQuickSize), [false, false, true, false]);
});
