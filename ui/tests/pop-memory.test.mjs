// v1.3.1: what the desk remembers about the windows of its panels: the place and size of each, which panels were in windows, and what a
// start of the desk does with them. No DOM: src/popMemory.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_PLACES, featuresAt, generalName, offerWords, placeOf, readOpen, readPlaces, sanePlace, startPlan, usablePlace, withPlace } from "../src/popMemory.ts";
import { panelRequest, popFeatures, popWindowName } from "../src/popout.ts";
import { PANEL_KINDS } from "../src/workspaceTree.ts";
import { readPopMessage } from "../src/popTrack.ts";

const ONE = { left: 0, top: 0, width: 1920, height: 1040, extended: false };
const TWO = { left: 0, top: 0, width: 1920, height: 1040, extended: true };
const dom = { panel: "dom", coin: "BTC" };
const place = (x, y, w = 420, h = 760) => ({ x, y, w, h });

test("a place is four whole numbers and a size a window can have; anything else is no place", () => {
  assert.deepEqual(sanePlace({ x: 10.4, y: -5, w: 400, h: 300 }), { x: 10, y: -5, w: 400, h: 300 });
  for (const bad of [null, 5, "x", {}, { x: 0, y: 0, w: 50, h: 300 }, { x: 0, y: 0, w: 400, h: 20 }, { x: Number.NaN, y: 0, w: 400, h: 300 }, { x: 0, y: 0, w: 1e7, h: 300 }, { x: 1e9, y: 0, w: 400, h: 300 }, { x: "1", y: 0, w: 400, h: 300 }]) assert.equal(sanePlace(bad), null, JSON.stringify(bad));
});

test("the places survive what a browser may hand back: a damaged store is an empty memory, a damaged entry is left out", () => {
  assert.deepEqual(readPlaces(null), {});
  assert.deepEqual(readPlaces(""), {});
  assert.deepEqual(readPlaces("{ not json"), {});
  assert.deepEqual(readPlaces("[1,2]"), {});
  assert.deepEqual(readPlaces(JSON.stringify({ a: place(1, 2), b: { x: 0 }, c: "no" })), { a: place(1, 2) });
});

test("a window is remembered under its own name and under its panel's, so the book of another market opens where the book stood", () => {
  const name = popWindowName(dom);
  assert.equal(name, "kerf-pop-dom-BTC");
  assert.equal(generalName(name, dom), "kerf-pop-dom");
  assert.equal(generalName("kerf-pop-analytics", { panel: "analytics" }), "kerf-pop-analytics");
  assert.equal(generalName("kerf-pop-panel-xray", { panel: "panel", kind: "xray" }), "kerf-pop-panel-xray");
  // a panel of BOTS is remembered as every other panel is
  assert.equal(generalName("kerf-pop-panel-bots-card", { panel: "panel", kind: "bots-card" }), "kerf-pop-panel-bots-card");
  const places = withPlace({}, name, generalName(name, dom), place(-1800, 120));
  assert.deepEqual(placeOf(places, name, "kerf-pop-dom"), place(-1800, 120));
  // the book of ETH has no place of its own yet: it takes the book's
  assert.deepEqual(placeOf(places, "kerf-pop-dom-ETH", "kerf-pop-dom"), place(-1800, 120));
  assert.equal(placeOf(places, "kerf-pop-chart-BTC", "kerf-pop-chart"), null, "a chart never stood anywhere");
  // moved again: both are the new place
  const moved = withPlace(places, name, "kerf-pop-dom", place(40, 60, 500, 800));
  assert.deepEqual(moved[name], place(40, 60, 500, 800));
  assert.deepEqual(moved["kerf-pop-dom"], place(40, 60, 500, 800));
  assert.equal(withPlace(places, name, "kerf-pop-dom", { x: 0, y: 0, w: 1, h: 1 }), places, "a size no window has changes nothing");
});

test("no more places than the limit are kept: the ones used longest ago give way", () => {
  let places = {};
  for (let i = 0; i < MAX_PLACES + 30; i += 1) places = withPlace(places, `kerf-pop-chart-M${i}`, "kerf-pop-chart", place(i, i));
  const names = Object.keys(places);
  assert.equal(names.length, MAX_PLACES);
  assert.ok(!names.includes("kerf-pop-chart-M0"), "the oldest is gone");
  assert.ok(names.includes(`kerf-pop-chart-M${MAX_PLACES + 29}`) && names.includes("kerf-pop-chart"), "the newest and the panel's own are kept");
});

test("one monitor: a corner on the screen is used; one that is off it (the second monitor is unplugged, past the edge) is not, and the window keeps its size", () => {
  assert.deepEqual(usablePlace(place(100, 80), ONE), { w: 420, h: 760, x: 100, y: 80 });
  for (const [x, y] of [[-1800, 120], [1900, 100], [100, 1030], [100, -40], [5000, 5000]]) assert.deepEqual(usablePlace(place(x, y), ONE), { w: 420, h: 760 }, `${x},${y}`);
  // a size larger than the screen is cut to it
  assert.deepEqual(usablePlace(place(0, 0, 2600, 1500), ONE), { w: 1920, h: 1040, x: 0, y: 0 });
});

test("two monitors: the corner is left to the browser, which knows where the second one is", () => {
  assert.deepEqual(usablePlace(place(-1800, 120), TWO), { w: 420, h: 760, x: -1800, y: 120 });
  assert.deepEqual(usablePlace(place(2400, 300), TWO), { w: 420, h: 760, x: 2400, y: 300 });
  // a browser that says nothing about its screen: the place as it was kept
  assert.deepEqual(usablePlace(place(-1800, 120), null), { w: 420, h: 760, x: -1800, y: 120 });
});

test("window.open is given the size the panel asks for, or the size and the corner the window had", () => {
  const base = popFeatures(dom);
  assert.equal(base, "popup=yes,width=380,height=720");
  assert.equal(featuresAt(base, null, ONE), base, "a window that never stood anywhere");
  assert.equal(featuresAt(base, place(100, 80), ONE), "popup=yes,width=420,height=760,left=100,top=80");
  assert.equal(featuresAt(base, place(-1800, 120), ONE), "popup=yes,width=420,height=760", "the monitor is gone: the size, and the browser's own place on the main screen");
  assert.equal(featuresAt(base, place(-1800, 120), TWO), "popup=yes,width=420,height=760,left=-1800,top=120");
  // a second window of the panel does not open exactly over the first
  assert.equal(featuresAt(base, place(100, 80), ONE, [{ x: 100, y: 80 }]), "popup=yes,width=420,height=760,left=132,top=112");
  assert.equal(featuresAt(base, place(100, 80), ONE, [{ x: 100, y: 80 }, { x: 132, y: 112 }]), "popup=yes,width=420,height=760,left=164,top=144");
  assert.equal(featuresAt(base, place(100, 80), ONE, [{ x: 900, y: 80 }]), "popup=yes,width=420,height=760,left=100,top=80");
});

test("which panels were in windows: read back as written, and anything that does not read as one is left out", () => {
  const list = [
    { id: "dom", name: "kerf-pop-dom-BTC", title: "DOM", request: dom },
    { id: "chart", name: "kerf-pop-chart-BTC", title: "Chart", request: { panel: "chart", coin: "BTC", interval: "5m" } },
    { id: "xray", name: "kerf-pop-panel-xray", title: "X-Ray Tape", request: { panel: "panel", kind: "xray" } },
  ];
  assert.deepEqual(readOpen(JSON.stringify(list)), list);
  assert.deepEqual(readOpen(null), []);
  assert.deepEqual(readOpen("{"), []);
  assert.deepEqual(readOpen(JSON.stringify({ id: "dom" })), []);
  assert.deepEqual(
    readOpen(JSON.stringify([list[0], list[0], { id: "", name: "x", request: dom }, { id: "a", name: "", request: dom }, { id: "b", name: "n" }, { id: "c", name: "n", request: { panel: "" } }, 7, null])),
    [list[0]],
    "the same panel twice, no id, no name, no request",
  );
  assert.equal(readOpen(JSON.stringify([{ id: "dom", name: "kerf-pop-dom-BTC", request: dom }]))[0].title, "dom", "a panel with no name kept is called by its id");
});

test("a start of the desk: the windows that are still there keep their panels, the desk's own window opens the rest, a browser offers them", () => {
  const remembered = [
    { id: "dom", name: "kerf-pop-dom-BTC", title: "DOM", request: dom },
    { id: "chart", name: "kerf-pop-chart-BTC", title: "Chart", request: { panel: "chart", coin: "BTC" } },
    { id: "gone", name: "kerf-pop-panel-xray", title: "X-Ray Tape", request: { panel: "panel", kind: "xray" } },
  ];
  const onDesk = ["chart", "dom", "order", "positions"];
  const ids = (plan) => ({ adopt: plan.adopt.map((e) => e.id), open: plan.open.map((e) => e.id), offer: plan.offer.map((e) => e.id) });
  const base = { remembered, onDesk, alive: [], native: false, atStart: true, sandbox: false };
  // a browser: an offer, never a window by itself; a panel that is no more on the desk is forgotten
  assert.deepEqual(ids(startPlan(base)), { adopt: [], open: [], offer: ["dom", "chart"] });
  // the desk's own window opens them
  assert.deepEqual(ids(startPlan({ ...base, native: true })), { adopt: [], open: ["dom", "chart"], offer: [] });
  // the page was reloaded and the book's window is still there
  assert.deepEqual(ids(startPlan({ ...base, alive: ["kerf-pop-dom-BTC"] })), { adopt: ["dom"], open: [], offer: ["chart"] });
  assert.deepEqual(ids(startPlan({ ...base, native: true, alive: ["kerf-pop-dom-BTC"] })), { adopt: ["dom"], open: ["chart"], offer: [] });
  // "Open my windows at start" off: a window that is there is still its panel's; nothing is opened or offered
  assert.deepEqual(ids(startPlan({ ...base, atStart: false, alive: ["kerf-pop-dom-BTC"] })), { adopt: ["dom"], open: [], offer: [] });
  assert.deepEqual(ids(startPlan({ ...base, native: true, atStart: false })), { adopt: [], open: [], offer: [] });
  // the demo of the website has no second window
  assert.deepEqual(ids(startPlan({ ...base, sandbox: true, alive: ["kerf-pop-dom-BTC"] })), { adopt: [], open: [], offer: [] });
});

test("the words of the offer, and the ping a desk asks the windows with", () => {
  assert.equal(offerWords(1), "1 window was open");
  assert.equal(offerWords(3), "3 windows were open");
  assert.deepEqual(readPopMessage({ kind: "ping", name: "*" }), { kind: "ping", name: "*" });
  assert.equal(readPopMessage({ kind: "pong", name: "*" }), null);
});

test("every panel of the desk has a window of its own: the chart, a further chart, the book, the ticket, the strip by its tab, the tape, analytics and the rest", () => {
  const context = { coin: "BTC", interval: "5m", bottomTab: "positions" };
  const names = {};
  for (const kind of PANEL_KINDS) {
    const asked = panelRequest(kind, context);
    assert.ok("request" in asked, `${kind}: ${asked.why ?? ""}`);
    names[kind] = popWindowName(asked.request);
  }
  assert.equal(names.chart, "kerf-pop-chart-BTC");
  assert.equal(names.dom, "kerf-pop-dom-BTC");
  assert.equal(names.order, "kerf-pop-panel-order");
  assert.equal(names.xray, "kerf-pop-panel-xray");
  assert.equal(names.analytics, "kerf-pop-analytics");
  // the strip opens the window of the tab it shows
  for (const [tab, name] of [["positions", "kerf-pop-positions"], ["orders", "kerf-pop-orders"], ["log", "kerf-pop-log"]]) assert.equal(popWindowName(panelRequest("positions", { ...context, bottomTab: tab }).request), name);
  // a further chart: its own market and timeframe
  assert.deepEqual(panelRequest("chart", { ...context, cell: { coin: "ETH", interval: "1h" } }).request, { panel: "chart", coin: "ETH", interval: "1h" });
  // no market yet: a chart and a book say why not, the others open
  assert.ok("why" in panelRequest("chart", { ...context, coin: "" }));
  assert.ok("why" in panelRequest("dom", { ...context, coin: "" }));
  assert.ok("request" in panelRequest("order", { ...context, coin: "" }));
});
