import assert from "node:assert/strict";
import { test } from "node:test";
import { menuItems, popoutItems } from "../src/chartMenu.ts";
import { openPopout, parsePop, popChartCoin, popFeatures, popTitle, popUrl, popWindowName, POP_PANELS, POP_TITLES, SANDBOX_POP_TITLE } from "../src/popout.ts";

test("every panel has an address that reads back as the same request", () => {
  const requests = [
    { panel: "chart", coin: "BTC", interval: "1m" },
    { panel: "chart", coin: "xyz:NVDA", interval: "1h" },
    { panel: "chart", coin: "@107", interval: "15m" },
    { panel: "dom", coin: "ETH" },
    { panel: "positions" },
    { panel: "orders" },
    { panel: "log" },
    { panel: "analytics" },
    { panel: "alerts" },
  ];
  for (const request of requests) {
    const url = popUrl(request);
    assert.ok(url.startsWith("/?pop="), url);
    assert.deepEqual(parsePop(url.slice(url.indexOf("?"))), request, url);
  }
  assert.equal(popUrl({ panel: "chart", coin: "BTC", interval: "1m" }), "/?pop=chart&coin=BTC&interval=1m");
  assert.equal(popUrl({ panel: "dom", coin: "BTC" }), "/?pop=dom&coin=BTC");
  assert.equal(popUrl({ panel: "positions" }), "/?pop=positions");
  assert.equal(popUrl({ panel: "analytics" }, "/desk/"), "/desk/?pop=analytics");
  // a market name with a colon or an at sign is encoded, and the address stays one query
  assert.equal(popUrl({ panel: "chart", coin: "xyz:NVDA" }), "/?pop=chart&coin=xyz%3ANVDA");
  assert.equal(popUrl({ panel: "dom", coin: "@107" }), "/?pop=dom&coin=%40107");
});

test("an address that is not a pop-out is not one", () => {
  for (const search of ["", "?", "?seed=42", "?pop=", "?pop=desk", "?pop=Chart", "?pop=chart%00", "?coin=BTC"]) assert.equal(parsePop(search), null, search);
  assert.equal(POP_PANELS.length, 8);
});

test("what an address adds is checked: a market only for a chart and a DOM, a timeframe only for a chart", () => {
  assert.deepEqual(parsePop("?pop=positions&coin=BTC&interval=1m"), { panel: "positions" });
  assert.deepEqual(parsePop("?pop=dom&coin=BTC&interval=1m"), { panel: "dom", coin: "BTC" });
  assert.deepEqual(parsePop("?pop=chart&coin=BTC&interval=2m"), { panel: "chart", coin: "BTC" });
  assert.deepEqual(parsePop("?pop=chart&interval=5m"), { panel: "chart", interval: "5m" });
  assert.deepEqual(parsePop("?pop=chart&coin=" + "x".repeat(41)), { panel: "chart" });
  assert.deepEqual(parsePop("?pop=chart&coin=" + "x".repeat(40)), { panel: "chart", coin: "x".repeat(40) });
  // other parameters of the page (the sandbox's seed) are no concern of it
  assert.deepEqual(parsePop("?seed=42&frozen=1&pop=chart&coin=ETH&interval=1h"), { panel: "chart", coin: "ETH", interval: "1h" });
});

test("one window per panel and market: opening it again brings the same one forward", () => {
  assert.equal(popWindowName({ panel: "chart", coin: "BTC" }), "kerf-pop-chart-BTC");
  assert.equal(popWindowName({ panel: "chart", coin: "BTC", interval: "5m" }), "kerf-pop-chart-BTC");
  assert.equal(popWindowName({ panel: "dom", coin: "ETH" }), "kerf-pop-dom-ETH");
  assert.equal(popWindowName({ panel: "positions" }), "kerf-pop-positions");
});

test("the window is a popup, sized for its panel", () => {
  for (const panel of POP_PANELS) {
    const features = popFeatures({ panel });
    assert.match(features, /^popup=yes,width=\d{3,4},height=\d{3,4}$/, panel);
  }
  assert.equal(popFeatures({ panel: "dom" }), "popup=yes,width=380,height=720");
});

test("opening: the window is asked for with the address, the name and the features", () => {
  const asked = [];
  const host = { open: (...args) => (asked.push(args), { closed: false }), path: "/", native: false };
  assert.deepEqual(openPopout({ panel: "chart", coin: "BTC", interval: "1m" }, host), { ok: true });
  assert.deepEqual(asked, [["/?pop=chart&coin=BTC&interval=1m", "kerf-pop-chart-BTC", "popup=yes,width=960,height=620"]]);
});

test("a browser that gives no window back has blocked it, and the answer says so", () => {
  const blocked = openPopout({ panel: "positions" }, { open: () => null, path: "/", native: false });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /The browser blocked the positions window\. Allow pop-ups for this address and try again\./);
  assert.match(openPopout({ panel: "log" }, { open: () => null, path: "/", native: false }).error, /execution log window/);
});

test("the desk's own window opens the pop-out itself and gives the page nothing back: not a block", () => {
  assert.deepEqual(openPopout({ panel: "dom", coin: "BTC" }, { open: () => null, path: "/", native: true }), { ok: true });
});

test("the title: the market and price, the timeframe, or the panel", () => {
  assert.equal(popTitle({ panel: "chart", coin: "BTC" }, "BTC", "65,000", "5m"), "BTC 65,000 · 5m | KERF");
  assert.equal(popTitle({ panel: "chart", coin: "BTC", interval: "1h" }, "BTC", "", undefined), "BTC · 1h | KERF");
  assert.equal(popTitle({ panel: "dom", coin: "HYPE/USDC" }, "HYPE/USDC", "30.5", undefined), "HYPE/USDC 30.5 · Order book | KERF");
  assert.equal(popTitle({ panel: "analytics" }, "", "", undefined), "Analytics | KERF");
  for (const panel of POP_PANELS) assert.ok(POP_TITLES[panel].length > 3);
  assert.match(SANDBOX_POP_TITLE, /^Pop-out windows need the desk \(kerf\.exe\)$/);
});

// the chart's right-click menu in a pop-out window

const input = (extra = {}) => ({ px: 99, pxText: "99", last: 100, bestBid: 99.5, bestAsk: 100.5, oneClick: false, quickUsd: 100, ...extra });

test("pop-out menu: the order forms are on the desk page, so a limit that would open one and the breakout entry are unavailable", () => {
  const items = popoutItems(menuItems(input()), false);
  const by = (action) => items.find((item) => item.action === action);
  for (const action of ["buy", "sell", "breakout"]) {
    assert.equal(by(action).enabled, false, action);
    assert.match(by(action).why, /on the desk page/);
  }
  // an alert needs no form
  assert.equal(by("alert").enabled, true);
  assert.deepEqual(items.map((item) => item.action), menuItems(input()).map((item) => item.action));
});

test("pop-out menu: with 1-click unlocked a limit goes out from this window; only the breakout form stays on the desk page", () => {
  const plain = menuItems(input({ oneClick: true }));
  const items = popoutItems(plain, true);
  assert.deepEqual(items.find((item) => item.action === "buy"), plain.find((item) => item.action === "buy"));
  assert.deepEqual(items.find((item) => item.action === "sell"), plain.find((item) => item.action === "sell"));
  assert.equal(items.find((item) => item.action === "breakout").enabled, false);
});

test("pop-out menu: the other items are the desk's own, untouched", () => {
  const withAlert = menuItems(input({ alert: { id: 3 }, drawing: { id: "d", kind: "hline", px: 98, pxText: "98" } }));
  const items = popoutItems(withAlert, false);
  for (const action of ["drawing-remove", "line-alert", "alert-remove", "alert"]) assert.deepEqual(items.find((item) => item.action === action), withAlert.find((item) => item.action === action), action);
});

test("a chart window opened on a market of its address keeps it until the desk's selection moves", () => {
  // first look: the desk is on HYPE, the address said ETH
  assert.equal(popChartCoin("ETH", "HYPE", undefined, true), "ETH");
  // nothing moved since: the same look again changes nothing
  assert.equal(popChartCoin("ETH", "HYPE", "HYPE", true), "ETH");
  // the desk goes to SOL: the window follows
  assert.equal(popChartCoin("ETH", "SOL", "HYPE", true), "SOL");
  assert.equal(popChartCoin("SOL", "SOL", "SOL", true), "SOL");
});

test("a chart window opened without a market takes the desk's, and follows it from there", () => {
  assert.equal(popChartCoin("", "HYPE", undefined, true), "HYPE");
  assert.equal(popChartCoin("", "HYPE", undefined, false), "HYPE", "pinned or not, it has no market of its own yet");
  assert.equal(popChartCoin("HYPE", "BTC", "HYPE", true), "BTC");
});

test("a pinned chart window never moves; set to follow again it takes the desk's market at once", () => {
  assert.equal(popChartCoin("ETH", "BTC", "HYPE", false), "ETH");
  assert.equal(popChartCoin("ETH", "BTC", null, false), "ETH");
  // back to follow: the window was not looking (null), so whatever the desk shows now is new
  assert.equal(popChartCoin("ETH", "BTC", null, true), "BTC");
  assert.equal(popChartCoin("ETH", "ETH", null, true), "ETH");
});

test("with no market selected on the desk yet a chart window keeps what it shows", () => {
  assert.equal(popChartCoin("ETH", "", undefined, true), "ETH");
  assert.equal(popChartCoin("", "", undefined, true), "");
  assert.equal(popChartCoin("ETH", "", "HYPE", false), "ETH");
});

test("following is a walk through the desk's selections: the window shows the last one", () => {
  let shown = "ETH";
  let seen;
  for (const [selected, follow] of [["HYPE", true], ["SOL", true], ["SOL", false], ["BTC", false], ["BTC", true], ["BTC", true], ["DOGE", true]]) {
    shown = popChartCoin(shown, selected, seen, follow);
    seen = follow ? selected : null;
  }
  assert.equal(shown, "DOGE");
  // the same walk with the window pinned from the start never leaves its market
  shown = "ETH";
  seen = undefined;
  for (const selected of ["HYPE", "SOL", "BTC"]) {
    shown = popChartCoin(shown, selected, seen, false);
    seen = null;
  }
  assert.equal(shown, "ETH");
});

test("the panels of BOTS have windows of their own: the list, the card of a bot, Activity, each under its own name; the list and the card carry CANCEL ALL and FLATTEN ALL", async () => {
  const { BOTS_POP_KINDS, BOTS_POP_TITLES, POP_KINDS, isBotsPopKind, popName, popTrades } = await import("../src/popout.ts");
  assert.deepEqual([...BOTS_POP_KINDS], ["bots-list", "bots-card", "bots-log"]);
  for (const kind of BOTS_POP_KINDS) {
    assert.ok(POP_KINDS.includes(kind), `${kind}: the windows part knows it (src/botsWindows.ts of the Bots part asks POP_KINDS)`);
    const request = { panel: "panel", kind };
    assert.equal(popUrl(request), `/?pop=panel&kind=${kind}`);
    assert.deepEqual(parsePop(popUrl(request).slice(1)), request, `${kind}: the address reads back`);
    // one window a panel, and the name its place is remembered under
    assert.equal(popWindowName(request), `kerf-pop-panel-${kind}`);
    assert.equal(popName(request), BOTS_POP_TITLES[kind]);
    assert.equal(popTitle(request, "", ""), `${BOTS_POP_TITLES[kind]} | KERF`);
    // Stop, Stop all and Move to Live cancel orders and close positions: the list and the card carry the pair; Activity only reads
    assert.equal(popTrades(request), kind !== "bots-log", `${kind}: ${kind === "bots-log" ? "no CANCEL ALL / FLATTEN ALL header, it sends no order" : "CANCEL ALL and FLATTEN ALL in the header"}`);
    assert.equal(popFeatures(request), "popup=yes,width=900,height=640");
  }
  assert.deepEqual(Object.values(BOTS_POP_TITLES), ["Bots", "Bot card", "Activity"]);
  assert.equal(isBotsPopKind("bots-list"), true);
  assert.equal(isBotsPopKind("order"), false);
  // a name that is no panel is no window
  assert.equal(parsePop("?pop=panel&kind=bots-keys"), null);
  assert.equal(parsePop("?pop=panel&kind=bots"), null);
});
