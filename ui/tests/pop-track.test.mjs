import assert from "node:assert/strict";
import { test } from "node:test";
import { panelRequest, parsePop, popName, popTitle, popUrl, popWindowName, POP_KINDS, POP_TITLES } from "../src/popout.ts";
import { ALIVE_EVERY_MS, GONE_AFTER_MS, channelName, createPopTracker, readPopMessage } from "../src/popTrack.ts";
import { PANEL_KINDS } from "../src/workspaceTree.ts";

const CONTEXT = { coin: "BTC", interval: "5m", bottomTab: "orders" };

test("every panel of the workspace opens in a window: the ones with a window of their own keep it, the others go through the panel request", () => {
  assert.deepEqual(panelRequest("chart", CONTEXT), { request: { panel: "chart", coin: "BTC", interval: "5m" } });
  assert.deepEqual(panelRequest("chart", { ...CONTEXT, cell: { coin: "ETH", interval: "1h" } }), { request: { panel: "chart", coin: "ETH", interval: "1h" } });
  assert.deepEqual(panelRequest("dom", CONTEXT), { request: { panel: "dom", coin: "BTC" } });
  assert.deepEqual(panelRequest("analytics", CONTEXT), { request: { panel: "analytics" } });
  // the positions panel opens the window of the tab it shows, when that tab has one
  for (const tab of ["positions", "orders", "log", "alerts"]) assert.deepEqual(panelRequest("positions", { ...CONTEXT, bottomTab: tab }), { request: { panel: tab } });
  for (const tab of ["basket", "stress", "desks", "scripts"]) assert.deepEqual(panelRequest("positions", { ...CONTEXT, bottomTab: tab }), { request: { panel: "positions" } });
  // a chart and a DOM need a market
  assert.deepEqual(panelRequest("chart", { ...CONTEXT, coin: "" }), { why: "no market selected" });
  assert.deepEqual(panelRequest("dom", { ...CONTEXT, coin: "" }), { why: "no market selected" });
  // every kind has one
  for (const kind of PANEL_KINDS) {
    const given = panelRequest(kind, CONTEXT);
    assert.ok("request" in given, kind);
    const url = popUrl(given.request);
    assert.deepEqual(parsePop(url.slice(url.indexOf("?"))), given.request, `${kind}: its address reads back`);
  }
  // 11 panels of the workspace go through the panel request, and the three panels of BOTS with them (v1.3.1)
  assert.equal(POP_KINDS.filter((kind) => PANEL_KINDS.includes(kind)).length, 11);
  assert.deepEqual(POP_KINDS.filter((kind) => !PANEL_KINDS.includes(kind)), ["bots-list", "bots-card", "bots-log"]);
});

test("a panel window: named after the panel, one window for one panel, and an address that names no panel of the workspace is no pop-out", () => {
  const request = { panel: "panel", kind: "order" };
  assert.equal(popUrl(request), "/?pop=panel&kind=order");
  assert.equal(popWindowName(request), "kerf-pop-panel-order");
  assert.equal(popName(request), "Order");
  assert.equal(popName({ panel: "dom" }), POP_TITLES.dom);
  assert.equal(popTitle(request, "", ""), "Order | KERF");
  for (const search of ["?pop=panel", "?pop=panel&kind=", "?pop=panel&kind=chart", "?pop=panel&kind=hologram", "?pop=panel&kind=dom"]) assert.equal(parsePop(search), null, search);
  assert.deepEqual(parsePop("?pop=panel&kind=guard"), { panel: "panel", kind: "guard" });
  // a kind is for the panel request only
  assert.deepEqual(parsePop("?pop=chart&kind=order&coin=BTC"), { panel: "chart", coin: "BTC" });
});

test("a window that is closed brings its panel back: the browser's window is asked, the desk's native one says when it leaves or goes quiet", () => {
  const tracker = createPopTracker();
  tracker.open("chart", "kerf-pop-chart-BTC", true, 1000);
  tracker.open("order", "kerf-pop-panel-order", false, 1000);
  assert.deepEqual(tracker.popped().sort(), ["chart", "order"]);
  assert.equal(tracker.nameOf("order"), "kerf-pop-panel-order");
  // nothing is closed yet
  assert.deepEqual(tracker.tick(2000, () => false), []);
  // a window that can be asked: closed
  assert.deepEqual(tracker.tick(3000, (id) => id === "chart"), ["chart"]);
  assert.deepEqual(tracker.popped(), ["order"]);
  // the native one keeps saying it is there
  for (let t = 3000; t < 40_000; t += ALIVE_EVERY_MS) {
    assert.deepEqual(tracker.hear({ kind: "alive", name: "kerf-pop-panel-order" }, t), []);
    assert.deepEqual(tracker.tick(t + 10, () => false), []);
  }
  // it says it is leaving
  assert.deepEqual(tracker.hear({ kind: "closed", name: "kerf-pop-panel-order" }, 41_000), ["order"]);
  assert.deepEqual(tracker.popped(), []);
  // a message about a window nobody watches changes nothing
  assert.deepEqual(tracker.hear({ kind: "closed", name: "kerf-pop-panel-rules" }, 42_000), []);
});

test("a native window that goes quiet is taken as gone after a while, not at once", () => {
  const tracker = createPopTracker();
  tracker.open("rules", "kerf-pop-panel-rules", false, 0);
  assert.deepEqual(tracker.tick(GONE_AFTER_MS - 1, () => false), []);
  assert.deepEqual(tracker.tick(GONE_AFTER_MS + 1, () => false), ["rules"]);
  // one that was heard lately is not
  tracker.open("guard", "kerf-pop-panel-guard", false, 10_000);
  tracker.hear({ kind: "alive", name: "kerf-pop-panel-guard" }, 16_000);
  assert.deepEqual(tracker.tick(20_000, () => false), []);
  assert.deepEqual(tracker.tick(16_000 + GONE_AFTER_MS + 1, () => false), ["guard"]);
  tracker.open("pairs", "kerf-pop-panel-pairs", true, 0);
  tracker.release("pairs");
  assert.deepEqual(tracker.popped(), []);
});

test("what the windows say on the channel: only a plain message with a name is heard; the channel is named after the desk's port", () => {
  assert.deepEqual(readPopMessage({ kind: "alive", name: "kerf-pop-panel-order" }), { kind: "alive", name: "kerf-pop-panel-order" });
  assert.deepEqual(readPopMessage({ kind: "closed", name: "x", extra: 1 }), { kind: "closed", name: "x" });
  assert.deepEqual(readPopMessage({ kind: "close", name: "x" }), { kind: "close", name: "x" });
  for (const bad of [null, 5, "x", [], {}, { kind: "alive" }, { kind: "alive", name: "" }, { kind: "alive", name: 5 }, { kind: "bark", name: "x" }, { kind: "alive", name: "x".repeat(121) }]) assert.equal(readPopMessage(bad), null, JSON.stringify(bad));
  assert.equal(channelName("8787"), "kerf-pop-8787");
  assert.equal(channelName(""), "kerf-pop-0");
  assert.equal(channelName("87 87/../"), "kerf-pop-8787");
});
