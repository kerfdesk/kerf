import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_ON_SPOT } from "../src/carry.ts";
import { arrange, buildCommands, GROUP_ORDER, marketEntries, parseRecent, pushRecent, RECENT_MAX, score } from "../src/commands.ts";
import { SANDBOX_POP_TITLE } from "../src/popout.ts";

const state = (extra = {}) => ({
  popout: null,
  sandbox: false,
  coin: "BTC",
  name: "BTC",
  spot: false,
  hasPosition: true,
  openPositions: 2,
  oneClick: false,
  execHotkeys: true,
  sound: true,
  chartLayout: "1",
  chartMode: "pulse",
  interval: "1m",
  domView: "book",
  bottomTab: "log",
  bottomHeight: "standard",
  accounts: [
    { name: "Main", address: "0x1111111111111111111111111111111111111111" },
    { name: "Scalp sub", address: "0x2222222222222222222222222222222222222222" },
    { name: "Carry sub", address: "0x3333333333333333333333333333333333333333" },
  ],
  account: "0x1111111111111111111111111111111111111111",
  workspaces: [
    { name: "Classic", kind: "preset" },
    { name: "Clean", kind: "preset" },
    { name: "Scalper", kind: "preset" },
    { name: "Orderflow", kind: "preset" },
    { name: "Morning", kind: "saved" },
    { name: "Review week", kind: "saved" },
  ],
  panels: [
    { kind: "chart", title: "Chart" },
    { kind: "dom", title: "DOM" },
    { kind: "xray", title: "X-Ray Tape" },
  ],
  flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: false, adaptive: false },
  rulesPaused: false,
  awake: { on: false, display: false, active: false, method: null, error: null },
  ...extra,
});

/** Actions that record what they were called with. */
function spy() {
  const calls = [];
  const act = new Proxy(
    {},
    {
      get: (_, name) => (...args) => {
        calls.push([name, ...args.map((arg) => (typeof arg === "object" && arg !== null && "label" in arg ? arg.label : arg))]);
        return Promise.resolve();
      },
    },
  );
  return { act, calls };
}

const build = (extra, calls = spy()) => ({ entries: buildCommands(state(extra), calls.act), ...calls });
const byId = (entries, id) => entries.find((entry) => entry.id === id);
const ids = (entries) => entries.map((entry) => entry.id);

test("every feature of the desk is a command", () => {
  const { entries } = build();
  const have = new Set(ids(entries));
  const wanted = [
    // the four tabs, Analytics, the alerts, the bottom panel
    "tab:radar", "tab:pairs", "tab:smart", "tab:guard", "bottom:analytics", "analytics:expand", "bottom:alerts", "bottom:log", "bottom:orders", "bottom:positions", "bottom:height",
    // charts: layout 1/2/4 and every timeframe, the book, the DOM ladder and the tape
    "charts:1", "charts:2", "charts:4", "chart:tf:1m", "chart:tf:5m", "chart:tf:15m", "chart:tf:30m", "chart:tf:1h", "chart:tf:4h", "dom:book", "dom:dom", "dom:tape", "dom:xray", "xray:wallets",
    // the order flow layers of the chart and the two guards of the order forms
    "study:absorption", "study:oiProfile", "study:whaleVwap", "study:tpo", "study:footTable", "study:magnets", "study:oi", "study:funding", "study:basis", "study:markOracle", "flow:cvd", "flow:footprint", "flow:vpvr", "flow:heatmap", "guard:toxicity", "guard:adaptive",
    // the keys that send, as rows
    "order:market:buy", "order:market:sell", "order:join:bid", "order:join:ask", "order:one-click", "order:size:half", "order:size:double", "tool:rr", "tool:hline",
    // the order forms
    "order:maker:buy", "order:maker:sell", "order:ladder", "order:twap", "order:iceberg", "order:entry", "basket",
    // positions: reverse, closes, bulk, stress
    "reverse", "close:25", "close:50", "close:75", "close:100", "chase-exit", "stop-to-be", "bulk:Close losers", "bulk:Close winners", "bulk:Close 25% of all", "bulk:Close 50% of all", "stress",
    // risk
    "cancel-all", "cancel-market", "cancel-last", "flatten-all",
    // layouts and pop-outs
    "layout:menu", "workspace:save", "workspace:manager", "workspace:reset", "workspace:apply:Clean", "workspace:apply:Scalper", "workspace:apply:Orderflow", "workspace:apply:Morning", "workspace:apply:Review week", "workspace:add:chart", "workspace:add:dom", "workspace:add:xray",
    "pop:chart", "pop:dom", "pop:positions", "pop:orders", "pop:log", "pop:analytics", "pop:alerts",
    // the desk
    "setup", "hotkeys", "quit", "sound", "test-audio", "drill-reconnect", "diagnostics", "report-bug",
    // accounts
    "account:0x2222222222222222222222222222222222222222", "account:0x3333333333333333333333333333333333333333",
  ];
  for (const id of wanted) assert.ok(have.has(id), `${id} is a command`);
  assert.equal(new Set(ids(entries)).size, entries.length, "no two commands share an id");
});

test("every command is in a group, and the groups are listed in their order", () => {
  const { entries } = build();
  for (const entry of entries) assert.ok(GROUP_ORDER.includes(entry.group), `${entry.id}: ${entry.group}`);
  const groups = [...new Set(entries.map((entry) => entry.group))];
  assert.deepEqual(groups, GROUP_ORDER.filter((group) => groups.includes(group)), "built in the order they are listed in");
  assert.deepEqual(groups, ["Navigate", "Charts", "Orders", "Positions", "Risk", "Layouts", "Pop-out", "Desk", "Setup", "Accounts"]);
});

test("the commands that have a hotkey show the key they have now", () => {
  const { entries } = build();
  const keys = Object.fromEntries(entries.filter((entry) => entry.keys).map((entry) => [entry.id, entry.keys]));
  const expected = {
    "bottom:analytics": "Alt+A",
    "chart:tf:1m": "1",
    "chart:tf:5m": "2",
    "chart:tf:15m": "3",
    "chart:tf:30m": "4",
    "chart:tf:1h": "5",
    "chart:tf:4h": "6",
    "chart:auto": "Alt+S",
    "chart:fit": "Alt+F",
    "chart:reset": "Alt+R",
    "chart:crosshair": "Alt+C",
    "chart:magnet": "M",
    "chart:levels": "L",
    "tool:rr": "Alt+B",
    "tool:hline": "Alt+H",
    "order:maker:buy": "Ctrl+Alt+B",
    "order:maker:sell": "Ctrl+Alt+S",
    "order:market:buy": "Ctrl+Shift+B",
    "order:market:sell": "Ctrl+Shift+S",
    "order:join:bid": "Ctrl+Alt+J",
    "order:join:ask": "Ctrl+Alt+K",
    "chase-exit": "Ctrl+Alt+Q",
    "stop-to-be": "Ctrl+Alt+E",
    "cancel-all": "Ctrl+Shift+X",
    "cancel-last": "Ctrl+Alt+Z",
    "flatten-all": "Ctrl+Shift+F",
    "layout:menu": "Alt+L",
    // the saved workspaces carry the keys of workspaces 1 and 2; the numbers after them are the slots with none saved
    "workspace:apply:Morning": "Alt+1",
    "workspace:apply:Review week": "Alt+2",
    "workspace:slot:3": "Alt+3",
    "workspace:slot:4": "Alt+4",
    "pop:chart": "Alt+P",
    setup: "Ctrl+,",
    hotkeys: "?",
    palette: "Ctrl+K",
    "account:0x2222222222222222222222222222222222222222": "Ctrl+Alt+2",
    "account:0x3333333333333333333333333333333333333333": "Ctrl+Alt+3",
  };
  for (const [id, key] of Object.entries(expected)) assert.equal(keys[id], key, id);
  // Cancel orders on this market has no default key (Esc closes things, it never cancels orders): its row has the action, no key
  assert.equal(keys["cancel-market"], undefined);
  assert.equal(byId(entries, "cancel-market").action, "cancel_market");
  // v1.1.4: Reverse Position has no default key either (it sat on Shift+R, next to Move Stop to Breakeven on Shift+E)
  assert.equal(keys.reverse, undefined);
  assert.equal(byId(entries, "reverse").action, "reverse");
  // v1.2.0: the four fixed-share closes have no default key either (a digit chord always had a navigation neighbour one modifier away)
  for (const id of ["close:25", "close:50", "close:75", "close:100"]) assert.equal(keys[id], undefined, id);
  // the old Alt+1..4 of the four pages are the workspaces' now: the page rows have no key until the user gives them one
  for (const id of ["tab:radar", "tab:pairs", "tab:smart", "tab:guard"]) assert.equal(keys[id], undefined, id);
  // no two rows name one key
  assert.equal(new Set(Object.values(keys)).size, Object.keys(keys).length);
});

test("an execution hotkey that is switched off says so in the row, a navigation hotkey never does", () => {
  const off = build({ execHotkeys: false }).entries;
  assert.match(byId(off, "stop-to-be").keysOff, /execution hotkeys are off/);
  assert.match(byId(off, "cancel-last").keysOff, /execution hotkeys are off/);
  assert.equal(byId(off, "reverse").keysOff, undefined, "no key, nothing to switch off");
  assert.equal(byId(off, "cancel-market").keysOff, undefined, "no key, nothing to switch off");
  assert.equal(byId(off, "cancel-all").keysOff, undefined);
  assert.equal(byId(off, "tab:radar").keysOff, undefined);
  const on = build({ execHotkeys: true }).entries;
  assert.equal(byId(on, "stop-to-be").keysOff, undefined);
});

test("a spot market: the ladder and the Passive TWAP are listed with the reason, the rest work", () => {
  const { entries } = build({ coin: "@107", name: "HYPE/USDC", spot: true, hasPosition: false });
  for (const id of ["order:ladder", "order:twap"]) {
    assert.equal(byId(entries, id).disabled, NOT_ON_SPOT, id);
    assert.match(byId(entries, id).label, /HYPE\/USDC$/);
  }
  for (const id of ["order:maker:buy", "order:maker:sell", "order:iceberg", "order:entry"]) assert.equal(byId(entries, id).disabled, undefined, id);
  // no position on a spot market: the commands on "its position" are not there at all
  for (const id of ["reverse", "close:25", "close:50", "close:100"]) assert.equal(byId(entries, id), undefined, id);
  const perp = build().entries;
  assert.equal(byId(perp, "order:ladder").disabled, undefined);
  assert.equal(byId(perp, "order:twap").disabled, undefined);
});

test("no market selected: what acts on the market says so", () => {
  const { entries } = build({ coin: "", name: "", hasPosition: false });
  for (const id of ["order:maker:buy", "order:maker:sell", "order:ladder", "order:iceberg", "order:entry", "pop:chart", "pop:dom"]) assert.equal(byId(entries, id).disabled, "no market selected", id);
  assert.equal(byId(entries, "cancel-market"), undefined);
  // what does not need a market is still there
  assert.equal(byId(entries, "cancel-all").disabled, undefined);
  assert.equal(byId(entries, "pop:positions").disabled, undefined);
});

test("Reverse and the closes of the market are listed only with a position on it", () => {
  const some = build().entries;
  assert.equal(byId(some, "reverse").label, "Reverse the position on BTC");
  assert.deepEqual(["close:25", "close:50", "close:100"].map((id) => byId(some, id).label), ["Close 25% of BTC", "Close 50% of BTC", "Close 100% of BTC"]);
  // what the key of the same name does: the 50% key is a maker, the others go at market
  assert.equal(byId(some, "close:50").hint, "maker, reduce-only");
  assert.equal(byId(some, "close:25").hint, "market IOC, reduce-only");
  assert.equal(byId(some, "close:100").hint, "market IOC, reduce-only");
  const none = build({ hasPosition: false }).entries;
  for (const id of ["reverse", "close:25", "close:50", "close:100"]) assert.equal(byId(none, id), undefined, id);
});

test("the bulk actions need an open position", () => {
  const none = build({ openPositions: 0, hasPosition: false }).entries;
  for (const id of ["bulk:Close losers", "bulk:Close winners", "bulk:Close 25% of all", "bulk:Close 50% of all"]) assert.equal(byId(none, id).disabled, "no open positions", id);
  assert.equal(byId(build().entries, "bulk:Close 25% of all").disabled, undefined);
  assert.equal(byId(build().entries, "bulk:Close 25% of all").hint, "positions · asks first");
});

test("the sandbox has no pop-out windows: each one is listed with the reason", () => {
  const { entries } = build({ sandbox: true });
  for (const id of ids(entries).filter((id) => id.startsWith("pop:"))) assert.equal(byId(entries, id).disabled, SANDBOX_POP_TITLE, id);
  assert.equal(ids(entries).filter((id) => id.startsWith("pop:")).length, 7);
});

test("what a command does: each one calls its action with what it names", () => {
  const { entries, calls } = build();
  const run = (id) => byId(entries, id).run();
  run("tab:guard");
  run("bottom:analytics");
  run("analytics:expand");
  run("charts:4");
  run("chart:tf:15m");
  run("dom:dom");
  run("order:twap");
  run("order:maker:sell");
  run("close:50");
  run("bulk:Close 50% of all");
  run("workspace:apply:Scalper");
  run("workspace:apply:Morning");
  run("pop:positions");
  run("pop:chart");
  run("account:0x2222222222222222222222222222222222222222");
  run("bottom:height");
  assert.deepEqual(calls.slice(0, 5), [["tab", "guard"], ["bottom", "analytics"], ["expandAnalytics"], ["charts", "4"], ["interval", "15m"]]);
  assert.deepEqual(calls[5], ["domView", "dom"]);
  assert.deepEqual(calls[6], ["order", "twap", true]);
  assert.deepEqual(calls[7], ["order", "maker", false]);
  assert.deepEqual(calls[8], ["action", "close_50"], "the same action as its key");
  assert.deepEqual(calls[9], ["bulk", { action: "trim", fraction: 0.5 }]);
  assert.deepEqual(calls[10], ["applyWorkspace", "Scalper"]);
  assert.deepEqual(calls[11], ["applyWorkspace", "Morning"]);
  assert.deepEqual(calls[12], ["popOut", { panel: "positions" }]);
  assert.deepEqual(calls[13], ["popOut", { panel: "chart", coin: "BTC", interval: "1m" }]);
  assert.equal(calls[14][0], "switchAccount");
  assert.deepEqual(calls[15], ["bottomHeight", "tall"]);
});

test("FLATTEN ALL and the Reverse and bulk commands only ask: the palette never sends them by itself", () => {
  const { entries, calls } = build();
  byId(entries, "flatten-all").run();
  byId(entries, "reverse").run();
  byId(entries, "bulk:Close losers").run();
  // flatten opens its confirmation, reverse and bulk their own: nothing that sends is called
  assert.deepEqual(calls.map((call) => call[0]), ["flatten", "reverse", "bulk"]);
  assert.equal(byId(entries, "flatten-all").tone, "ask");
  assert.ok(!calls.some((call) => ["cancelAll", "cancelMarket"].includes(call[0])));
});

test("the bottom panel's height command says which way it goes", () => {
  assert.equal(byId(build().entries, "bottom:height").label, "Make the bottom panel taller");
  assert.equal(byId(build({ bottomHeight: "tall" }).entries, "bottom:height").label, "Make the bottom panel shorter");
});

test("the sound command follows the switch; the current layout, timeframe and view are marked", () => {
  assert.equal(byId(build().entries, "sound").label, "Mute execution sounds");
  assert.equal(byId(build({ sound: false }).entries, "sound").label, "Unmute execution sounds");
  const marked = build({ chartMode: "candles", chartLayout: "2", interval: "5m", domView: "tape" }).entries;
  assert.equal(byId(marked, "charts:2").hint, "now");
  assert.notEqual(byId(marked, "charts:1").hint, "now");
  assert.equal(byId(marked, "chart:tf:5m").hint, "now");
  assert.equal(byId(marked, "dom:tape").hint, "now");
  assert.notEqual(byId(marked, "dom:xray").hint, "now");
  assert.equal(byId(build({ domView: "xray" }).entries, "dom:xray").hint, "now");
  // the pulse chart has no layout of candles
  assert.notEqual(byId(build({ chartMode: "pulse", chartLayout: "2" }).entries, "charts:2").hint, "now");
});

test("the account on screen is not offered; a saved account of a number carries Ctrl+Alt+number", () => {
  const { entries } = build();
  assert.equal(byId(entries, "account:0x1111111111111111111111111111111111111111"), undefined);
  assert.equal(byId(entries, "account:0x2222222222222222222222222222222222222222").label, "Switch account -> Scalp sub");
  assert.equal(byId(entries, "account:0x2222222222222222222222222222222222222222").hint, "0x2222...2222");
  const many = build({ accounts: Array.from({ length: 11 }, (_, i) => ({ name: `a${i}`, address: `0x${String(i + 1).padStart(40, "0")}` })), account: null }).entries;
  assert.equal(byId(many, `account:0x${"10".padStart(40, "0")}`).keys, undefined, "only nine have a number");
  assert.equal(byId(many, `account:0x${"9".padStart(40, "0")}`).keys, "Ctrl+Alt+9");
});

test("in a pop-out window: no tabs, layouts, Setup, quit or accounts; the market, risk and desk commands stay", () => {
  const { entries } = build({ popout: "positions" });
  const have = new Set(ids(entries));
  for (const gone of ["tab:radar", "bottom:analytics", "charts:2", "order:maker:buy", "layout:menu", "pop:chart", "setup", "quit", "account:0x2222222222222222222222222222222222222222", "basket", "stress"]) assert.ok(!have.has(gone), `${gone} is not in a pop-out`);
  for (const kept of ["reverse", "close:50", "bulk:Close losers", "cancel-all", "cancel-market", "flatten-all", "sound", "test-audio", "drill-reconnect", "diagnostics", "report-bug", "hotkeys"]) assert.ok(have.has(kept), `${kept} is in a pop-out`);
  assert.ok(!have.has("chart:tf:1m"), "only a chart window has timeframes");
  const chart = build({ popout: "chart" }).entries;
  assert.deepEqual(ids(chart).filter((id) => id.startsWith("chart:tf:")), ["chart:tf:1m", "chart:tf:5m", "chart:tf:15m", "chart:tf:30m", "chart:tf:1h", "chart:tf:4h", "chart:tf:1d"], "the seven timeframes, in the order of the keys 1 to 7");
  assert.equal(byId(chart, "chart:tf:1m").hint, "now");
});

// markets and search

const market = (extra) => ({ coin: "BTC", dex: "", hip3: false, mark: 65000, sz_decimals: 5, volume: 5e9, kind: "perp", ...extra });
const MARKETS = [
  market({ coin: "ETH", mark: 3400, sz_decimals: 4, volume: 2e9 }),
  market({ coin: "BTC", volume: 5e9 }),
  market({ coin: "xyz:NVDA", dex: "xyz", hip3: true, mark: 130.65, sz_decimals: 3, volume: 1e9 }),
  market({ coin: "@107", kind: "spot", name: "HYPE/USDC", base: "HYPE", quote: "USDC", mark: 30.5, sz_decimals: 2, volume: 3e8, px_max_decimals: 8 }),
];

test("markets: most traded first, a spot pair by its name and still found by its coin", () => {
  const rows = marketEntries(MARKETS, async () => {});
  assert.deepEqual(rows.map((row) => row.label), ["BTC", "ETH", "xyz:NVDA", "HYPE/USDC"]);
  assert.ok(rows.every((row) => row.group === "Markets"));
  assert.match(rows[2].hint, /^HIP-3 · xyz · 130\.65 · \$1\.00B$/);
  assert.match(rows[3].hint, /^spot · /);
  const all = [...build().entries, ...rows];
  assert.equal(arrange(all, "@107", [])[0].label, "HYPE/USDC");
  assert.equal(arrange(all, "hype", [])[0].label, "HYPE/USDC");
});

test("search: the market symbol first, then the label's start, a word's start, a part, a keyword, letters in order", () => {
  const { entries } = build();
  const all = [...entries, ...marketEntries(MARKETS, async () => {})];
  assert.equal(arrange(all, "btc", [])[0].id, "market:BTC", "the symbol");
  assert.equal(arrange(all, "xyz", [])[0].id, "market:xyz:NVDA", "the symbol after its dex prefix");
  assert.equal(arrange(all, "nvda", [])[0].id, "market:xyz:NVDA");
  // the label's start beats a word in the middle
  assert.equal(arrange(all, "open", [])[0].label, "Open Edge Radar");
  assert.equal(arrange(all, "reverse", [])[0].id, "reverse");
  assert.equal(arrange(all, "basket", [])[0].id, "basket");
  assert.equal(arrange(all, "stress", [])[0].id, "stress");
  // a word of the label ("Ladder" in "Smart Maker & Ladder")
  assert.ok(arrange(all, "ladder", []).map((e) => e.id).includes("tab:smart"));
  // a keyword the label does not hold
  assert.ok(arrange(all, "liquidation", []).map((e) => e.id).includes("stress"));
  assert.ok(arrange(all, "dead", []).length === 0 || !arrange(all, "dead", []).some((e) => e.id === "quit"), "no stray match");
  // letters in order, three or more
  assert.ok(arrange(all, "strt", []).map((e) => e.id).includes("stress"));
  assert.ok(!arrange(all, "xq", []).some((e) => e.group !== "Markets"), "two letters are not enough for a command to fit by letters in order");
  assert.deepEqual(arrange(all, "qqqqq", []), []);
});

test("search: several words fit when each is in the label or its keywords", () => {
  const { entries } = build();
  const found = arrange(entries, "close 50", []).map((entry) => entry.id);
  assert.ok(found.includes("close:50"));
  assert.ok(!found.includes("close:25"), "25 is not 50");
  assert.ok(arrange(entries, "trim 50", []).map((e) => e.id).includes("bulk:Close 50% of all"));
  assert.ok(arrange(entries, "layout save", []).map((e) => e.id).includes("workspace:save"));
  assert.ok(arrange(entries, "pop positions", []).map((e) => e.id).includes("pop:positions"));
});

test("search: the order of equal fits is the order of the list; the bulk Close 25% of all comes before Close 50% of all, and the old word still finds them", () => {
  const trims = arrange(build().entries, "trim", []).map((entry) => entry.label);
  // the old word is a keyword of the four bulk closes now, not the start of two labels: the four fit equally and keep the order of the list
  assert.deepEqual(trims.slice(0, 4), ["Close losers", "Close winners", "Close 25% of all", "Close 50% of all"]);
  assert.deepEqual(arrange(build().entries, "of all", []).map((entry) => entry.label).slice(0, 2), ["Close 25% of all", "Close 50% of all"]);
  assert.equal(score({ label: "Trim 25%", group: "Positions" }, "trim"), 80);
  assert.equal(score({ label: "Open the stress test", group: "Navigate" }, "stress"), 60);
  assert.equal(score({ label: "BTC", group: "Markets" }, "btc"), 100);
  assert.equal(score({ label: "Anything", group: "Desk" }, "  "), 1);
});

test("a command that cannot run now is found like any other, with its reason", () => {
  const { entries } = build({ coin: "@107", name: "HYPE/USDC", spot: true, hasPosition: false });
  const row = arrange(entries, "ladder", []).find((entry) => entry.id === "order:ladder");
  assert.equal(row.disabled, NOT_ON_SPOT);
});

test("nothing typed: the recent commands first, then each group in its order, then the busiest markets", () => {
  const { entries } = build();
  const all = [...entries, ...marketEntries(Array.from({ length: 30 }, (_, i) => market({ coin: `M${i}`, volume: 1000 - i })), async () => {})];
  const listed = arrange(all, "", ["stress", "tab:pairs", "gone-command", "market:M3"]);
  assert.deepEqual(listed.slice(0, 2).map((entry) => [entry.id, entry.group]), [["stress", "Recent"], ["tab:pairs", "Recent"]]);
  assert.equal(listed.filter((entry) => entry.id === "stress").length, 1, "a recent command is not listed twice");
  assert.equal(listed.filter((entry) => entry.id === "tab:pairs").length, 1);
  const order = [...new Set(listed.map((entry) => entry.group))];
  assert.deepEqual(order, ["Recent", ...GROUP_ORDER.filter((group) => group !== "Recent" && order.includes(group))]);
  assert.equal(listed.filter((entry) => entry.group === "Markets").length, 12, "twelve markets");
  assert.equal(listed.filter((entry) => entry.group === "Markets")[0].label, "M0", "the most traded first");
  // the rest is in the groups' order, each group in the order it was built
  assert.deepEqual(listed.filter((entry) => entry.group === "Navigate").slice(0, 3).map((entry) => entry.id), ["tab:radar", "tab:smart", "tab:guard"]);
});

test("nothing typed: a recent command that cannot run now is not listed under Recent", () => {
  const { entries } = build({ openPositions: 0, hasPosition: false });
  const listed = arrange(entries, "", ["bulk:Close 25% of all", "tab:radar"]);
  assert.deepEqual(listed.filter((entry) => entry.group === "Recent").map((entry) => entry.id), ["tab:radar"]);
});

test("search: among equal fits the command used last comes first", () => {
  const { entries } = build();
  const plain = arrange(entries, "open", []).map((entry) => entry.id);
  assert.equal(plain[0], "tab:radar");
  const favoured = arrange(entries, "open", ["tab:guard"]).map((entry) => entry.id);
  assert.equal(favoured[0], "tab:guard");
  assert.equal(favoured.length, plain.length);
  // a better fit is never pushed down by recency
  const fit = arrange(entries, "reverse", ["tab:guard", "stress"]).map((entry) => entry.id);
  assert.equal(fit[0], "reverse");
});

test("the last five commands are remembered, newest first, each once", () => {
  let recent = [];
  for (const id of ["a", "b", "c", "d", "e", "f"]) recent = pushRecent(recent, id);
  assert.deepEqual(recent, ["f", "e", "d", "c", "b"]);
  assert.equal(recent.length, RECENT_MAX);
  assert.deepEqual(pushRecent(recent, "c"), ["c", "f", "e", "d", "b"]);
  // a market is not a command
  assert.deepEqual(pushRecent(["a"], "market:BTC"), ["a"]);
});

test("what is remembered is read back safely: any storage content is fine", () => {
  assert.deepEqual(parseRecent(JSON.stringify(["a", "b"])), ["a", "b"]);
  assert.deepEqual(parseRecent(""), []);
  assert.deepEqual(parseRecent("not json"), []);
  assert.deepEqual(parseRecent("{}"), []);
  assert.deepEqual(parseRecent(JSON.stringify([1, null, "ok", "", "market:BTC", { x: 1 }])), ["ok"]);
  assert.equal(parseRecent(JSON.stringify(Array.from({ length: 20 }, (_, i) => `c${i}`))).length, RECENT_MAX);
  assert.deepEqual(parseRecent(JSON.stringify(["x".repeat(500)])), []);
});

test("X-Ray is two commands: its tape and its wallets; both are found by name, by X-Ray and by what they hold", () => {
  const { entries, calls } = build();
  byId(entries, "dom:xray").run();
  byId(entries, "xray:wallets").run();
  assert.deepEqual(calls, [["xray", "tape"], ["xray", "wallets"]]);
  for (const query of ["xray", "x-ray", "whale", "watch list", "hlp", "magnets", "mirror", "fade", "taker"]) {
    const found = arrange(entries, query, []).map((entry) => entry.id);
    assert.ok(found.includes("dom:xray") || found.includes("xray:wallets"), `"${query}" finds X-Ray: ${found.join(", ")}`);
  }
  assert.equal(arrange(entries, "show x-ray", [])[0].id, "dom:xray");
  assert.equal(arrange(entries, "x-ray: wal", [])[0].id, "xray:wallets");
  // in a pop-out window there is no order book card to switch
  const popout = buildCommands(state({ popout: "chart" }), spy().act).map((entry) => entry.id);
  assert.ok(!popout.includes("dom:xray") && !popout.includes("xray:wallets"));
});

test("the order flow layers and the two guards are commands: each says which way it goes, both are found by what they are", () => {
  const { entries, calls } = build();
  for (const id of ["study:absorption", "study:oiProfile", "study:whaleVwap"]) byId(entries, id).run();
  byId(entries, "guard:toxicity").run();
  byId(entries, "guard:adaptive").run();
  assert.deepEqual(calls, [["flowStudy", "absorption"], ["flowStudy", "oiProfile"], ["flowStudy", "whaleVwap"], ["flowGuard", "toxicity", true], ["flowGuard", "adaptive", true]]);
  assert.equal(byId(entries, "study:oiProfile").label, "Show the OI profile (net longs/shorts)");
  assert.equal(byId(entries, "guard:toxicity").label, "Smart Maker: turn the Toxicity Guard on");
  assert.match(byId(entries, "guard:toxicity").hint, /off by default/);
  // switched on, they offer to switch off, and the Guards run with the opposite value
  const on = build({ flow: { absorption: true, oiProfile: true, whaleVwap: true, toxicity: true, adaptive: true } });
  assert.equal(byId(on.entries, "study:absorption").label, "Hide absorption markers on the chart");
  assert.equal(byId(on.entries, "study:whaleVwap").hint, "now on");
  byId(on.entries, "guard:toxicity").run();
  byId(on.entries, "guard:adaptive").run();
  assert.deepEqual(on.calls, [["flowGuard", "toxicity", false], ["flowGuard", "adaptive", false]]);
  for (const [query, id] of [["absorption", "study:absorption"], ["oi profile", "study:oiProfile"], ["net longs", "study:oiProfile"], ["whale", "study:whaleVwap"], ["toxicity", "guard:toxicity"], ["vpin", "guard:toxicity"], ["adaptive", "guard:adaptive"], ["twap depth", "guard:adaptive"]]) {
    assert.ok(arrange(entries, query, []).some((entry) => entry.id === id), `"${query}" finds ${id}`);
  }
  // Adaptive Slice is for perps: a spot market lists it with the reason
  assert.equal(byId(build({ spot: true }).entries, "guard:adaptive").disabled, NOT_ON_SPOT);
  // in a pop-out window there is no chart menu or order form to switch
  const popout = buildCommands(state({ popout: "chart" }), spy().act).map((entry) => entry.id);
  assert.ok(!popout.some((id) => id.startsWith("study:") || id.startsWith("guard:")));
});

test("rules, news, the MCP panel and Keep Awake are commands: each opens or does what it says, and says why it cannot", () => {
  const { entries, calls } = build();
  assert.equal(byId(entries, "bottom:rules").label, "Open Rules");
  assert.equal(byId(entries, "bottom:news").label, "Open News");
  byId(entries, "bottom:rules").run();
  byId(entries, "bottom:news").run();
  byId(entries, "setup:mcp").run();
  assert.deepEqual(calls, [["bottom", "rules"], ["bottom", "news"], ["mcp"]]);
  assert.equal(byId(entries, "setup:mcp").label, "Open the MCP panel");
  // one row pauses and resumes
  const pause = byId(entries, "rules:pause");
  assert.equal(pause.label, "Pause all rules");
  assert.equal(pause.group, "Risk");
  pause.run();
  assert.deepEqual(calls.at(-1), ["rulesPause", true]);
  const paused = build({ rulesPaused: true });
  assert.equal(byId(paused.entries, "rules:pause").label, "Resume all rules");
  byId(paused.entries, "rules:pause").run();
  assert.deepEqual(paused.calls.at(-1), ["rulesPause", false]);
  // Keep Awake: the two rows of the brief
  const awake = byId(entries, "awake:toggle");
  assert.equal(awake.label, "Keep this computer awake while KERF runs");
  assert.equal(awake.disabled, undefined);
  awake.run();
  assert.deepEqual(calls.at(-1), ["keepAwake", true]);
  assert.equal(byId(entries, "awake:screen").label, "Keep the screen on too");
  byId(entries, "awake:screen").run();
  assert.deepEqual(calls.at(-1), ["keepAwake", true, true]);
  const on = build({ awake: { on: true, display: true, active: true, method: "IOPMAssertion", error: null } });
  assert.equal(byId(on.entries, "awake:toggle").label, "Stop keeping this computer awake");
  byId(on.entries, "awake:toggle").run();
  assert.deepEqual(on.calls.at(-1), ["keepAwake", false]);
  byId(on.entries, "awake:screen").run();
  assert.deepEqual(on.calls.at(-1), ["keepAwake", true, false]);
  // the sandbox cannot do it, and the row says so in place of its hint
  const sandbox = build({ sandbox: true });
  assert.equal(byId(sandbox.entries, "awake:toggle").disabled, "not available in the browser");
  assert.equal(byId(sandbox.entries, "awake:screen").disabled, "not available in the browser");
  // an older desk that sends no Keep Awake
  assert.match(byId(build({ awake: undefined }).entries, "awake:toggle").disabled, /older than Keep Awake/);
});

test("in a pop-out whose market is not the ticket's, the rows that enter say why they cannot, those that close or reverse go; the desk's own go by the ticket", () => {
  const ticket = { coin: "ETH", name: "ETH", spot: false };
  const rows = ["order:market:buy", "order:market:sell", "order:join:bid", "order:join:ask"];
  for (const popout of ["chart", "dom"]) {
    const entries = build({ popout, ticket, oneClick: true }).entries;
    for (const id of rows) assert.equal(byId(entries, id).disabled, "this window shows BTC, Order is on ETH", `${popout} ${id}`);
    for (const id of rows) assert.equal(byId(build({ popout, oneClick: true }).entries, id).disabled, undefined, `${popout} ${id}: the same market`);
    for (const id of ["reverse", "close:50", "close:100", "cancel-market"]) assert.equal(byId(entries, id).disabled, undefined, `${popout} ${id}`);
  }
  for (const id of rows) assert.equal(byId(build({ ticket, oneClick: true }).entries, id).disabled, undefined, `the desk page: ${id}`);
});

test("a panel is found by its whole name: Order is not Order book, whose name only begins with it (v1.3.1, the panels' names)", () => {
  // the book stands before the ticket in the list of panels, as on the desk
  const panels = [
    { kind: "chart", title: "Chart" },
    { kind: "dom", title: "Order book" },
    { kind: "order", title: "Order" },
    { kind: "positions", title: "Positions" },
  ];
  const { entries } = build({ panels });
  assert.equal(arrange(entries, "add panel: Order", [])[0].id, "workspace:add:order");
  assert.equal(arrange(entries, "add panel: Order book", [])[0].id, "workspace:add:dom");
  assert.equal(arrange(entries, "add panel: order b", [])[0].id, "workspace:add:dom", "a name still being typed is the longer one");
  for (const { kind, title } of panels) assert.equal(arrange(entries, `add panel: ${title}`, [])[0].id, `workspace:add:${kind}`, title);
  // the end of a label is worth more than a part of it and less than the start of a word
  const row = (label) => ({ id: label, group: "Layouts", label });
  assert.ok(score(row("+ Add panel: Order"), "panel: order") > score(row("+ Add panel: Order book"), "panel: order"));
  assert.ok(score(row("+ Add panel: Order"), "panel: order") < score(row("Order now"), "order"));
});

// v1.3.1 (look-131, I.5, the old links): the L2 Replay Lab was the SCRIPTS tab of the classic desk; on the new desk it is Review, Replay. The search
// offered "Open Replay Lab" there with the Labs switch off and opened Strategies with it; with the switch on "l2 replay lab" found nothing at all.
test("the new desk: the Replay Lab of the search is Review, Replay, with Labs on or off; the classic desk keeps its tab", () => {
  const desk = { shell: "modes", mode: "trading", focus: false, layout: null, density: "comfortable" };
  for (const labs of [true, false]) {
    const { entries, calls } = build({ labs, desk });
    for (const query of ["l2 replay lab", "replay lab", "replay"]) {
      const first = arrange(entries, query, []).filter((entry) => !entry.disabled)[0];
      assert.ok(first, `labs ${labs}, "${query}": something is offered`);
      if (query !== "replay") assert.equal(first.id, "page:replay", `labs ${labs}, "${query}": the first row (${first.id} ${first.label})`);
    }
    const row = byId(entries, "page:replay");
    assert.equal(row.label, "Open Replay");
    row.run();
    assert.deepEqual(calls.at(-1), ["review", "replay"], `labs ${labs}: it opens the Replay page of Review`);
    // nothing on this desk is called the Replay Lab and opens another page
    for (const entry of entries) assert.ok(!/replay lab/i.test(entry.label) || entry.id === "page:replay", `labs ${labs}: ${entry.id} "${entry.label}"`);
    // the scripts are still found, by the page's own row
    assert.equal(arrange(entries, "backtest", []).filter((entry) => !entry.disabled)[0].id, "page:strategies", `labs ${labs}: "backtest"`);
  }
  // the classic desk: the tab as it was
  const classic = build({ labs: false, desk: { ...desk, shell: "classic" } });
  assert.equal(byId(classic.entries, "page:replay"), undefined);
  const tab = byId(classic.entries, "bottom:scripts");
  assert.equal(tab.label, "Open Replay Lab");
  tab.run();
  assert.deepEqual(classic.calls.at(-1), ["bottom", "scripts"]);
});

// LEDGER 155: "journal" and "cost" opened Review on whatever page it stood, and the page asked for was one more click away.
test("the new desk: a page of Review is found by its name and opens as that page", () => {
  const desk = { shell: "modes", mode: "trading", focus: false, layout: null, density: "comfortable" };
  const { entries, calls } = build({ desk });
  for (const [query, page] of [["journal", "journal"], ["cost", "cost"], ["costs", "cost"], ["fees", "cost"], ["leak audit", "cost"], ["replay lab", "replay"]]) {
    const first = arrange(entries, query, []).filter((entry) => !entry.disabled)[0];
    first.run();
    assert.deepEqual(calls.at(-1), ["review", page], `"${query}": ${first.id} ${first.label}`);
  }
  assert.equal(arrange(entries, "review", [])[0].id, "mode:review", "the mode itself, as before");
  const classic = build({ desk: { ...desk, shell: "classic" } });
  for (const id of ["page:cost", "page:journal"]) assert.equal(byId(classic.entries, id), undefined, `${id}: the classic desk has no such page`);
});

test("\"theme\" gives the choice of a theme first, and a row that sends an order is found by its own words only", () => {
  const { act, calls } = spy();
  const all = buildCommands(state(), act);
  const found = (query) => arrange(all, query, []);
  for (const query of ["theme", "them", "dark theme", "light mode"]) assert.equal(found(query)[0].id, "theme", query);
  found("theme")[0].run();
  assert.deepEqual(calls.at(-1), ["setupOn", "workspace", "appearance"]);
  // what sends an order, by the names a person would look for: found, and first
  for (const [query, id] of [["buy market", "order:market:buy"], ["take", "take-now"], ["chase exit", "chase-exit"], ["reverse", "reverse"], ["flatten", "flatten-all"]]) assert.equal(found(query)[0].id, id, query);
  assert.ok(found("reveres").some((entry) => entry.id === "reverse"), "two letters swapped");
  const orders = all.filter((entry) => entry.sends);
  assert.ok(orders.length >= 15, String(orders.length));
  // the words of every other row bring no order that does not have them itself
  const words = (text) => (text ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3);
  const foreign = new Set(all.filter((entry) => !entry.sends).flatMap((entry) => words(entry.label)));
  for (const word of foreign)
    for (const entry of found(word)) if (entry.sends) assert.ok(words(`${entry.label} ${entry.keywords}`).some((own) => own.startsWith(word)) || `${entry.label} ${entry.keywords}`.toLowerCase().includes(` ${word}`), `${word}: ${entry.label}`);
});
