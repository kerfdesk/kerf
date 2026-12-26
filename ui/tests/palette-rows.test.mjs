// The command palette's rows of the second kind: every action of the hotkey catalogue with the key it has now, the
// workspaces, every chart layer, Setup's tabs and controls, the fuzzy search over a full market list and how fast it is.
// No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STUDY_MENU } from "../src/analysis.ts";
import { arrange, buildCommands, marketEntries, score } from "../src/commands.ts";
import { FLOW_VIEWS } from "../src/flow.ts";
import { ACTIONS, defaultBindings, withBinding } from "../src/hotkeyCatalog.ts";
import { SETUP_CONTROLS, SETUP_TABS } from "../src/setupSearch.ts";
import { allowed, modeLine, slownessNode } from "./timed.mjs";

const state = (extra = {}) => ({
  popout: null,
  sandbox: false,
  coin: "BTC",
  name: "BTC",
  spot: false,
  hasPosition: true,
  openPositions: 2,
  oneClick: true,
  execHotkeys: true,
  sound: true,
  chartLayout: "1",
  chartMode: "pulse",
  sync: { on: true, charts: 2 },
  interval: "1m",
  domView: "book",
  bottomTab: "log",
  bottomHeight: "standard",
  accounts: [
    { name: "Main", address: "0x1111111111111111111111111111111111111111" },
    { name: "Scalp sub", address: "0x2222222222222222222222222222222222222222" },
  ],
  account: "0x1111111111111111111111111111111111111111",
  flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: false, adaptive: false },
  rulesPaused: false,
  awake: { on: false, display: false, active: false, method: null, error: null },
  workspaces: [
    { name: "Clean", kind: "preset" },
    { name: "Scalper", kind: "preset" },
    { name: "Orderflow", kind: "preset" },
    { name: "Morning", kind: "saved" },
  ],
  panels: [
    { kind: "chart", title: "Chart" },
    { kind: "dom", title: "DOM" },
  ],
  ...extra,
});

function spy() {
  const calls = [];
  const act = new Proxy({}, { get: (_, name) => (...args) => (calls.push([name, ...args]), Promise.resolve()) });
  return { act, calls };
}
const build = (extra, recorder = spy()) => ({ entries: buildCommands(state(extra), recorder.act), ...recorder });
const byId = (entries, id) => entries.find((entry) => entry.id === id);

test("every action of the hotkey catalogue is a row, and the row names the key the action has now", () => {
  const bindings = withBinding(withBinding(defaultBindings(), "buy_market", "Ctrl+Alt+Shift+Y"), "close_25", "");
  // (the rows of the modes, the focus mode and the sliding panels are those of the new desk of v1.3: the palette is told the desk is on screen)
  const { entries } = build({ bindings, desk: { shell: "modes", mode: "trading", focus: false, layout: "standard", density: "comfortable" } });
  for (const action of ACTIONS) {
    const rows = entries.filter((entry) => entry.action === action.id);
    assert.ok(rows.length >= 1, `${action.id} has a row`);
    for (const row of rows) assert.equal(row.keys, bindings[action.id] || undefined, `${action.id}: ${row.id}`);
  }
  assert.equal(byId(entries, "order:market:buy").keys, "Ctrl+Alt+Shift+Y", "a key the user moved is the key the row shows");
  assert.equal(byId(entries, "close:25").keys, undefined, "an action with no key shows none");
  // no row names an action that is not in the catalogue
  for (const entry of entries) if (entry.action) assert.ok(ACTIONS.some((action) => action.id === entry.action), `${entry.id}: ${entry.action}`);
});

test("the row of an execution action says the key is off while the switch is off; a navigation key never does", () => {
  const off = build({ execHotkeys: false }).entries;
  for (const action of ACTIONS) {
    for (const row of off.filter((entry) => entry.action === action.id && entry.keys)) {
      assert.equal(row.keysOff !== undefined, action.gate === "exec", `${action.id} (${row.id})`);
    }
  }
});

test("the rows that send what a key sends go through the catalogue: the same action, the same rules", () => {
  const { entries, calls } = build();
  for (const [id, action] of [
    ["order:market:buy", "buy_market"],
    ["order:market:sell", "sell_market"],
    ["order:join:bid", "join_bid"],
    ["order:join:ask", "join_ask"],
    ["cancel-last", "cancel_last"],
    ["chase-exit", "chase_exit"],
    ["stop-to-be", "stop_to_be"],
    ["order:one-click", "toggle_one_click"],
    ["order:size:half", "size_half"],
    ["order:size:double", "size_double"],
    ["tool:rr", "tool_rr"],
    ["tool:hline", "tool_hline"],
    ["workspace:slot:2", "workspace_2"],
  ]) {
    calls.length = 0;
    byId(entries, id).run();
    assert.deepEqual(calls.map((call) => call.filter((part) => part !== undefined)), [["action", action]], id);
  }
  // a market order that was shown first goes as it was shown (U-22)
  const shown = { coin: "BTC", size: { usd: null, size: 0.5 } };
  for (const id of ["order:market:buy", "order:market:sell"]) {
    calls.length = 0;
    byId(entries, id).run(shown);
    assert.equal(calls[0][2], shown, id);
  }
  // 1-click must be unlocked for a join; the row says why it cannot run
  const locked = build({ oneClick: false }).entries;
  assert.equal(byId(locked, "order:join:bid").disabled, "1-click trading is locked");
  assert.equal(byId(locked, "order:one-click").label, "Unlock 1-click trading");
  assert.equal(byId(build({ oneClick: true }).entries, "order:one-click").label, "Lock 1-click trading");
  // no market: the orders say so
  const none = build({ coin: "", name: "", hasPosition: false }).entries;
  for (const id of ["order:market:buy", "order:market:sell", "order:join:bid", "order:join:ask"]) assert.equal(byId(none, id).disabled, "no market selected", id);
});

test("the position rows: Close 75% and Chase Exit and the stop to breakeven are listed with a position, and a spot market says why they cannot", () => {
  const { entries } = build();
  assert.equal(byId(entries, "close:75").label, "Close 75% of BTC");
  assert.equal(byId(entries, "chase-exit").label, "Chase Exit BTC");
  assert.match(byId(entries, "stop-to-be").label, /^Move the stop of BTC to breakeven$/);
  const spot = build({ coin: "@107", name: "HYPE/USDC", spot: true }).entries;
  assert.match(byId(spot, "chase-exit").disabled, /perp/);
  assert.match(byId(spot, "stop-to-be").disabled, /spot/);
  const flat = build({ hasPosition: false }).entries;
  for (const id of ["close:75", "chase-exit", "stop-to-be"]) assert.equal(byId(flat, id), undefined, id);
});

test("workspaces: the built-in ones and every saved layout by name, Save layout as, every panel to add, Reset workspace", () => {
  const { entries, calls } = build();
  assert.equal(byId(entries, "workspace:apply:Clean").label, "Workspace: Clean");
  assert.equal(byId(entries, "workspace:apply:Morning").hint, "saved layout");
  byId(entries, "workspace:apply:Orderflow").run();
  byId(entries, "workspace:save").run();
  byId(entries, "workspace:add:dom").run();
  byId(entries, "workspace:reset").run();
  byId(entries, "workspace:manager").run();
  assert.deepEqual(calls, [["applyWorkspace", "Orderflow"], ["saveWorkspaceAs"], ["addPanel", "dom"], ["resetWorkspace"], ["openLayoutsManager"]]);
  assert.equal(byId(entries, "workspace:save").label, "Save layout as…");
  assert.equal(byId(entries, "workspace:add:chart").label, "+ Add panel: Chart");
  assert.match(byId(entries, "workspace:reset").hint, /^asks first/);
  // the first saved layout is workspace 1: its key is the row's key; the slots after the saved ones are the classic pages (1 to 4)
  assert.equal(byId(entries, "workspace:apply:Morning").keys, "Alt+1");
  assert.equal(byId(entries, "workspace:slot:2").hint, "none saved: the Pairs / Spread page");
  assert.equal(byId(entries, "workspace:slot:5").quiet, "key");
  // a pop-out window has no workspace
  assert.ok(!buildCommands(state({ popout: "chart" }), spy().act).some((entry) => entry.id.startsWith("workspace:")));
});

test("every study of the Studies menu and every order flow view of the chart is a row that says which way it goes", () => {
  const { entries, calls } = build({ studies: { tpo: true, magnets: false }, flowViews: { cvd: true, footprint: false } });
  for (const study of STUDY_MENU) assert.ok(byId(entries, `study:${study.id}`), `study:${study.id}`);
  for (const view of FLOW_VIEWS) assert.ok(byId(entries, `flow:${view.id}`), `flow:${view.id}`);
  assert.equal(byId(entries, "study:tpo").label, "Hide TPO profile");
  assert.equal(byId(entries, "study:tpo").hint, "now on");
  assert.equal(byId(entries, "study:magnets").label, "Show Liquidation magnets");
  assert.equal(byId(entries, "flow:cvd").label, "Hide CVD");
  assert.equal(byId(entries, "flow:footprint").label, "Show Footprint");
  // the footprint table needs the Footprint view
  assert.equal(byId(entries, "study:footTable").disabled, "switch Footprint on in Flow first");
  assert.equal(byId(build({ flowViews: { footprint: true } }).entries, "study:footTable").disabled, undefined);
  byId(entries, "study:magnets").run();
  byId(entries, "flow:vpvr").run();
  assert.deepEqual(calls, [["flowStudy", "magnets"], ["flowView", "vpvr"]]);
  // the X-Ray layer (liquidation magnets) is found by its name
  assert.ok(arrange(entries, "magnets", []).some((entry) => entry.id === "study:magnets"));
});

test("Setup: a row for each of its five tabs and for each control that can be found in it; each opens Setup there", () => {
  const { entries, calls } = build();
  assert.equal(SETUP_TABS.length, 5);
  for (const tab of SETUP_TABS) {
    assert.equal(byId(entries, `setup:tab:${tab.id}`).label, `Setup: ${tab.label}`);
    assert.equal(byId(entries, `setup:tab:${tab.id}`).group, "Setup");
  }
  const withRows = SETUP_CONTROLS.filter((control) => control.palette);
  assert.ok(withRows.length >= 35, `${withRows.length} controls have a row`);
  for (const control of withRows) assert.equal(byId(entries, `setup:control:${control.id}`).label, `Setup: ${control.label}`, control.id);
  // a hotkey of the catalogue is a row of the palette already: the Setup list does not repeat it
  assert.ok(!entries.some((entry) => entry.id.startsWith("setup:control:hotkey:")));
  byId(entries, "setup:tab:risk").run();
  byId(entries, "setup:control:toxicity").run();
  byId(entries, "setup:control:rotate-agent").run();
  assert.deepEqual(calls, [["setupOn", "risk"], ["setupOn", "risk", "toxicity"], ["setupOn", "account", "rotate-agent"]]);
  assert.equal(byId(entries, "setup:control:toxicity").hint, "Risk & Execution · Advanced");
  assert.equal(byId(entries, "setup:control:size-mode").hint, "Risk & Execution");
  assert.equal(arrange(entries, "setup: toxicity", [])[0].id, "setup:control:toxicity");
  assert.equal(arrange(entries, "setup risk", [])[0].group, "Setup");
  // not in a pop-out
  assert.ok(!buildCommands(state({ popout: "chart" }), spy().act).some((entry) => entry.group === "Setup"));
});

test("a row that is only there for its key is found by the key and by nothing else: it is no noise among the accounts and workspaces that are saved", () => {
  const { entries } = build();
  const found = (query) => arrange(entries, query, []).map((entry) => entry.id);
  // by the key
  assert.ok(found("ctrl+alt+5").includes("account:slot:5"));
  assert.ok(found("ctrl+alt 5").includes("account:slot:5"));
  assert.ok(found("alt+7").includes("workspace:slot:7"));
  assert.ok(found("ctrl+alt+1").includes(`account:active:0x1111111111111111111111111111111111111111`), "the active account's number");
  // not by its words
  for (const query of ["account", "switch account", "saved account", "workspace", "switch to workspace", "active", "no saved"]) {
    assert.ok(!found(query).some((id) => id.startsWith("account:slot:") || /^workspace:slot:[5-9]$/.test(id) || id.startsWith("account:active:")), `"${query}" shows no key-only row`);
  }
  // and the list nothing typed shows has none of them either
  assert.ok(!arrange(entries, "", []).some((entry) => entry.quiet));
  // a row that is quiet but not key-only is found like any other
  assert.ok(found("command palette").includes("palette"));
});

test("the timeframes are rows: '5m' and '1h' find them", () => {
  const { entries } = build();
  assert.equal(arrange(entries, "5m", [])[0].id, "chart:tf:5m");
  assert.equal(arrange(entries, "1h", [])[0].id, "chart:tf:1h");
  assert.equal(arrange(entries, "15m", [])[0].id, "chart:tf:15m");
  assert.equal(arrange(entries, "30m", [])[0].id, "chart:tf:30m");
  assert.equal(arrange(entries, "4h", [])[0].id, "chart:tf:4h");
});

// the ranker

const row = (label, extra = {}) => ({ label, group: "Desk", keywords: "", ...extra });

test("fuzzy: letters in order find a row, a word start and a run of letters rank it higher", () => {
  assert.ok(score(row("Open the stress test"), "strt") > 0);
  // the letters have to be there in that order
  assert.equal(score(row("Open the stress test"), "retsrt"), 0);
  assert.equal(score(row("Cancel All"), "lnc"), 0);
  // a word start beats the middle of a word
  assert.ok(score(row("Smart Maker & Ladder"), "sml") > score(row("Reversal marker ladder"), "sml"));
  assert.ok(score(row("Cancel All"), "cnl") > score(row("Switch account -> Scalp sub"), "cnl"));
  // a run of letters beats the same letters at the starts of words
  assert.ok(score(row("Toxicity Guard"), "toxg") > score(row("Turn on the xylophone, gently"), "toxg"));
  // two letters are not enough to fit by letters in order, three are
  assert.equal(score(row("Reverse the position on BTC"), "rv"), 0);
  assert.ok(score(row("Reverse the position on BTC"), "rvs") > 0);
  // the exact tiers - the whole text, its start, a word's start, a part of it - beat every fuzzy fit
  const exact = [score(row("Stress"), "stress"), score(row("Stress test"), "stress"), score(row("Open the stress test"), "stress"), score(row("Unstressed"), "stress")];
  assert.deepEqual(exact, [100, 80, 60, 50]);
  const fuzzy = score(row("Open the stress test"), "strt");
  assert.ok(fuzzy >= 11 && fuzzy <= 48, `a fuzzy fit is 11 to 48: ${fuzzy}`);
  // a keyword is a plain fit of its own
  assert.equal(score(row("x", { keywords: "stress" }), "stress"), 30);
});

test("fuzzy: one transposed pair of letters still finds the row, in a label word, in a keyword and in a market symbol", () => {
  assert.ok(score(row("Reverse the position on BTC"), "reveres") > 0, "reveres");
  assert.ok(score(row("Reverse the position on BTC"), "rveerse") > 0, "rveerse");
  assert.ok(score(row("Open the stress test"), "stres") > 0, "a start of a word is not a typo");
  assert.ok(score(row("Open the stress test"), "strses") > 0, "strses");
  assert.ok(score(row("Cancel All"), "cancle") > 0, "cancle");
  assert.ok(score(row("Dev tools", { keywords: "diagnostics support" }), "diagnostcis") > 0, "a keyword with a swap");
  assert.ok(score(row("Keep this computer awake", { keywords: "caffeine" }), "cafefine") > 0, "a keyword");
  assert.ok(score({ label: "BTC", group: "Markets" }, "bct") > 0, "BCT finds BTC");
  assert.ok(score({ label: "ETH", group: "Markets" }, "eht") > 0, "EHT finds ETH");
  // but it is a lower fit than any exact one, and two swaps, or a letter wrong, find nothing
  assert.ok(score(row("Reverse the position on BTC"), "reveres") < 30);
  assert.equal(score(row("Reverse the position on BTC"), "rveerses"), 0);
  assert.equal(score(row("Reverse the position on BTC"), "reverxe"), 0);
  assert.equal(score({ label: "BTC", group: "Markets" }, "bxc"), 0);
  assert.equal(score({ label: "BTC", group: "Markets" }, "btcx"), 0, "a market is not found by letters in order");
});

test("search: the exact ticker comes first among the markets; the exact ticker beats a command that merely contains it", () => {
  const markets = ["BTC", "BTCDOM", "ETH", "SOL", "xyz:NVDA", "xyz:TSLA"].map((coin, i) => ({ coin, dex: coin.includes(":") ? "xyz" : "", hip3: coin.includes(":"), mark: 100, sz_decimals: 2, volume: 1e9 - i * 1e6, kind: "perp" }));
  const all = [...build().entries, ...marketEntries(markets, async () => {})];
  assert.equal(arrange(all, "btc", [])[0].id, "market:BTC");
  assert.equal(arrange(all, "eth", [])[0].id, "market:ETH");
  assert.equal(arrange(all, "nvda", [])[0].id, "market:xyz:NVDA");
  assert.equal(arrange(all, "TSLA", [])[0].id, "market:xyz:TSLA");
  assert.equal(arrange(all, "bct", [])[0].id, "market:BTC", "a transposed ticker");
});

test("search over a full market list is instant: a few thousand rows rank in a few milliseconds", (t) => {
  // the 12 ms is held as it stands on the gate machine (KERF_TIMED_TESTS=1) and times the slowness of this machine anywhere else (timed.mjs)
  const slowBefore = slownessNode();
  const markets = Array.from({ length: 2500 }, (_, i) => ({ coin: i % 3 === 0 ? `xyz:T${i}` : `COIN${i}`, dex: i % 3 === 0 ? "xyz" : "", hip3: i % 3 === 0, mark: 10 + i, sz_decimals: 2, volume: 1e9 - i * 1e5, kind: "perp" }));
  const all = [...build().entries, ...marketEntries(markets, async () => {})];
  assert.ok(all.length > 2600);
  const queries = ["b", "bu", "buy", "buy market", "cls", "toxg", "reveres", "setup risk", "5m", "coin12", "t99", "zzzz", "workspace", "chart", "k"];
  // the first pass builds the per-row text once; the keystrokes after it only compare
  for (const query of queries) arrange(all, query, []);
  const started = performance.now();
  let rounds = 0;
  for (let round = 0; round < 6; round += 1) {
    for (const query of queries) {
      arrange(all, query, ["tab:radar"]);
      rounds += 1;
    }
  }
  const each = (performance.now() - started) / rounds;
  const slow = Math.max(slowBefore, slownessNode());
  t.diagnostic(`${each.toFixed(2)} ms a keystroke (${modeLine(slow)})`);
  assert.ok(each < allowed(12, slow), `a keystroke over ${all.length} rows took ${each.toFixed(2)} ms: it has to fit a frame (16 ms) with room for the page`);
});

test("what stands on the screen is found by its name alone: X-Ray is Show X-Ray, not the first row that begins with the word", () => {
  const { entries } = build();
  for (const [query, label] of [["X-Ray", "Show X-Ray"], ["x-ray", "Show X-Ray"]]) {
    assert.equal(arrange(entries, query, [])[0].label, label, query);
  }
  // a longer name still finds its own row
  assert.equal(arrange(entries, "x-ray: top", [])[0].id, "xray:top");
});
