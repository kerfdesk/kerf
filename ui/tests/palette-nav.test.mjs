// The command palette's words and its search, without a page: what a trader types in a hurry finds the command first (live,
// unlock, account, setup, reset, tilt, flatten), the commands that came with the polish pass (Unlock Live Mode / Go LIVE, Lock to
// PAPER, Switch Account, Toggle Tilt Guard, the Setup tabs, the honest Toxicity Guard row), a row that cannot run never leads, and the
// search over the whole catalogue with 700 markets fits a frame. The keyboard and the pointer are checked in a browser
// (tests/palette-keys-visual.test.mjs). No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { arrange, buildCommands, LEAD_SCORE, marketEntries, score } from "../src/commands.ts";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { DEFAULT_TILT_CONFIG, tiltToggle } from "../src/tilt.ts";
import { TOXICITY_TAG } from "../src/toxicity.ts";
import { allowed, modeLine, slownessNode } from "./timed.mjs";

const NOW = 1_795_800_000_000;

const tiltView = (extra = {}) => ({
  schema_version: 1,
  mode: "off",
  paper: true,
  note: null,
  config: { ...DEFAULT_TILT_CONFIG, ...(extra.config ?? {}) },
  day: { start_ms: NOW - 3_600_000, ends_ms: NOW + 3_600_000, net_usd: 0, limit_usd: null, start_equity: null, trades: 0, wins: 0, losses: 0 },
  streak: { losses: 0, max: null },
  revenge: { active: false, until_ms: null, base_usd: null, max_entry_usd: null, coin: null },
  lock: null,
  blocked: 0,
  last_block: null,
  ...extra,
  ...(extra.config ? { config: { ...DEFAULT_TILT_CONFIG, ...extra.config } } : {}),
});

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
  ],
  account: "0x1111111111111111111111111111111111111111",
  workspaces: [
    { name: "Clean", kind: "preset" },
    { name: "Scalper", kind: "preset" },
    { name: "Orderflow", kind: "preset" },
  ],
  panels: [{ kind: "chart", title: "Chart" }],
  flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: false, adaptive: false },
  rulesPaused: false,
  awake: { on: false, display: false, active: false, method: null, error: null },
  // the desk as the sandbox starts: PAPER on mainnet, the mainnet lock closed, the guard off
  goLive: { ready: true, why: null, network: "mainnet", mainnetLocked: true },
  mode: { live: false, mainnetOpen: false },
  tilt: tiltToggle(tiltView(), NOW),
  ...extra,
});

function spy() {
  const calls = [];
  const act = new Proxy({}, { get: (_, name) => (...args) => (calls.push([name, ...args]), Promise.resolve()) });
  return { act, calls };
}
const build = (extra, recorder = spy()) => ({ entries: buildCommands(state(extra), recorder.act), ...recorder });
const byId = (entries, id) => entries.find((entry) => entry.id === id);
const first = (entries, query, recent = []) => arrange(entries, query, recent)[0]?.id;

// the sandbox's markets and a few hundred more: the palette searches commands and markets together
const markets = (count) =>
  Array.from({ length: count }, (_, i) => ({ coin: i % 3 === 0 ? `xyz:T${i}` : i % 7 === 0 ? `@${i}` : `COIN${i}`, name: i % 7 === 0 ? `TOK${i}/USDC` : undefined, kind: i % 7 === 0 ? "spot" : "perp", dex: i % 3 === 0 ? "xyz" : "", hip3: i % 3 === 0, mark: 10 + i, sz_decimals: 2, volume: 1e9 - i * 1e5 }));

test("what a trader types in a hurry finds its command in the first row", () => {
  const { entries } = build();
  const wanted = [
    ["live", "go-live"],
    ["unlock", "go-live"],
    ["unl", "go-live"],
    ["go live", "go-live"],
    ["account", "account:0x2222222222222222222222222222222222222222"],
    ["switch account", "account:0x2222222222222222222222222222222222222222"],
    ["setup", "setup"],
    ["open setup", "setup"],
    ["reset", "chart:reset"],
    ["reset chart", "chart:reset"],
    ["tilt", "tilt-toggle"],
    ["flatten", "flatten-all"],
    ["flat", "flatten-all"],
    ["close all", "flatten-all"],
    ["panic", "flatten-all"],
  ];
  for (const [query, id] of wanted) assert.equal(first(entries, query), id, `"${query}" finds ${id} first`);
  // the typed words are not taken from the rows they only start: "close" is still the closes, "switch" the tabs, "reset w" the workspace
  assert.ok(first(entries, "close").startsWith("close:") || first(entries, "close").startsWith("bulk:"), `close: ${first(entries, "close")}`);
  assert.equal(first(entries, "reset workspace"), "workspace:reset");
  assert.equal(first(entries, "reset w"), "workspace:reset");
  assert.notEqual(first(entries, "switch"), "account:0x2222222222222222222222222222222222222222", "a phrase leads only once its second word has begun");
  // a ticker still beats every command: the exact market first
  const all = [...entries, ...marketEntries([{ coin: "LIVE", kind: "perp", dex: "", hip3: false, mark: 1, sz_decimals: 1, volume: 1 }], async () => {})];
  assert.equal(first(all, "live"), "market:LIVE", "an exact symbol is the market, not Unlock Live Mode");
});

test("a lead is a plain tier of its own: above every prefix, under an exact symbol, and never for a row that cannot run", () => {
  assert.equal(LEAD_SCORE, 90);
  const row = (extra = {}) => ({ label: "Open Setup", group: "Desk", keywords: "", lead: "setup", ...extra });
  assert.equal(score(row(), "setup"), 90);
  assert.equal(score(row(), "set"), 90, "from three letters");
  assert.ok(score(row(), "se") < 90, "two letters lead nothing: the row is found like any other");
  assert.equal(score(row({ label: "Setup: Account" }), "setup"), 90, "the lead beats the label's own start");
  assert.equal(score(row({ disabled: "no" }), "setup"), 60, "a disabled row falls back to its words: no lead");
  assert.equal(score(row({ lead: undefined }), "setup"), 60);
  assert.equal(score(row({ lead: "close all, panic" }), "close"), 0, "the first word of a phrase leads nothing alone");
  assert.equal(score(row({ lead: "close all, panic" }), "close a"), 90);
  assert.equal(score(row({ lead: "close all, panic" }), "close all"), 90);
  assert.equal(score(row({ lead: "close all, panic" }), "pan"), 90);
  assert.equal(score({ label: "LIVE", group: "Markets" }, "live"), 100);
  assert.ok(score({ label: "LIVEX", group: "Markets" }, "live") < LEAD_SCORE, "a market's symbol start is under a lead");
});

test("Unlock Live Mode while the mainnet lock is closed opens the last step of Connect Wallet the way the top bar's LIVE does; with the lock open it is Go LIVE (MAINNET) as before", () => {
  const { entries, calls } = build();
  const row = byId(entries, "go-live");
  assert.equal(row.label, "Unlock Live Mode");
  assert.equal(row.tone, "ask");
  assert.equal(row.disabled, undefined, "the way in is always open: Setup says what is missing");
  assert.match(row.hint, /^opens the last check in Connect Wallet · asks first$/);
  row.run();
  assert.deepEqual(calls, [["unlockLive"]], "one action: the page decides between the last step of Connect Wallet and the step that needs something, and never unlocks by itself");
  assert.equal(byId(entries, "go-live").group, "Desk");
  // an account or an agent is missing: Setup opens on the step that needs it, and the row says so instead of promising the last check
  const missing = byId(build({ goLive: { ready: true, why: null, network: "mainnet", mainnetLocked: true, unlock: "setup" } }).entries, "go-live");
  assert.equal(missing.label, "Unlock Live Mode");
  assert.equal(missing.hint, "opens Setup on the step that is missing");
  // the wallet or the trading agent is missing: the Connect Wallet wizard, the door the top bar's LIVE goes through
  const walk = byId(build({ goLive: { ready: true, why: null, network: "mainnet", mainnetLocked: true, unlock: "wizard" } }).entries, "go-live");
  assert.equal(walk.hint, "opens Connect Wallet on the step that is missing");
  // the lock is open: the page's own question, as today; the words of a blocker when something else is missing
  const open = build({ goLive: { ready: true, why: null, network: "mainnet", mainnetLocked: false } });
  assert.equal(byId(open.entries, "go-live").label, "Go LIVE (MAINNET)");
  byId(open.entries, "go-live").run();
  assert.deepEqual(open.calls, [["goLive"]]);
  const blocked = byId(build({ goLive: { ready: false, why: "no agent key is set up", network: "mainnet", mainnetLocked: false } }).entries, "go-live");
  assert.equal(blocked.label, "Go LIVE (MAINNET)");
  assert.equal(blocked.disabled, "no agent key is set up");
  // testnet has no lock: it is Go LIVE (TESTNET)
  assert.equal(byId(build({ goLive: { ready: true, why: null, network: "testnet" } }).entries, "go-live").label, "Go LIVE (TESTNET)");
  // an older caller that does not say whether the lock is closed gets the old row
  assert.equal(byId(build({ goLive: { ready: true, why: null, network: "mainnet" } }).entries, "go-live").label, "Go LIVE (MAINNET)");
  // already LIVE: no way to go LIVE
  assert.equal(byId(build({ goLive: null, mode: { live: true, mainnetOpen: true } }).entries, "go-live"), undefined);
  // never in a pop-out window
  assert.equal(byId(build({ popout: "positions" }).entries, "go-live"), undefined);
  // found by what a trader would type
  for (const query of ["unlock live", "mainnet lock", "go live", "real orders"]) assert.ok(arrange(entries, query, []).some((entry) => entry.id === "go-live"), query);
});

test("Lock to PAPER: from LIVE it posts the lock and leads for 'lock', 'paper' and 'live'; in PAPER with the lock open it only closes the lock; with it closed it is a quiet disabled row", () => {
  const live = build({ goLive: null, mode: { live: true, mainnetOpen: true } });
  const row = byId(live.entries, "lock-paper");
  assert.equal(row.label, "Lock to PAPER");
  assert.equal(row.disabled, undefined);
  assert.equal(row.quiet, undefined);
  assert.match(row.hint, /real orders stop/);
  row.run();
  assert.deepEqual(live.calls, [["lockToPaper"]]);
  for (const query of ["lock", "paper", "lock to paper", "live"]) assert.equal(first(live.entries, query), "lock-paper", `LIVE: "${query}"`);
  // testnet has no lock: LIVE there goes back by the plain switch, and the row says Back to PAPER
  const testnet = build({ goLive: null, mode: { live: true, mainnetOpen: false, testnet: true } });
  assert.equal(byId(testnet.entries, "lock-paper").label, "Back to PAPER");
  assert.match(byId(testnet.entries, "lock-paper").hint, /testnet has no lock/);
  assert.equal(byId(testnet.entries, "lock-paper").disabled, undefined);
  for (const query of ["lock", "paper", "back to paper", "live"]) assert.equal(first(testnet.entries, query), "lock-paper", `testnet LIVE: "${query}"`);
  // PAPER with the lock open: the lock is what it closes
  const open = build({ goLive: { ready: true, why: null, network: "mainnet", mainnetLocked: false }, mode: { live: false, mainnetOpen: true } });
  assert.equal(byId(open.entries, "lock-paper").disabled, undefined);
  assert.match(byId(open.entries, "lock-paper").hint, /stays in PAPER/);
  assert.equal(first(open.entries, "lock"), "lock-paper");
  assert.equal(first(open.entries, "live"), "go-live", "in PAPER 'live' is the way to LIVE");
  // PAPER with the lock closed: nothing to lock; the row is there for a search and says why, and is not in the list nothing typed shows
  const closed = byId(build().entries, "lock-paper");
  assert.equal(closed.disabled, "already in PAPER, with the mainnet lock closed");
  assert.equal(closed.quiet, true);
  assert.ok(!arrange(build().entries, "", []).some((entry) => entry.id === "lock-paper"));
  assert.ok(arrange(build().entries, "lock to paper", []).some((entry) => entry.id === "lock-paper"));
  assert.notEqual(first(build().entries, "lock"), "lock-paper", "a disabled row does not lead");
  // before the desk has said which mode it is in, and in a pop-out window: no row
  assert.equal(byId(build({ mode: null }).entries, "lock-paper"), undefined);
  assert.equal(byId(build({ popout: "orders" }).entries, "lock-paper"), undefined);
});

test("Switch Account: the saved accounts are the rows and lead for 'account'; with none to switch to, the row says so and where to add one", () => {
  const { entries, calls } = build();
  const row = byId(entries, "account:0x2222222222222222222222222222222222222222");
  assert.equal(row.group, "Accounts");
  row.run();
  assert.deepEqual(calls, [["switchAccount", { name: "Scalp sub", address: "0x2222222222222222222222222222222222222222" }]]);
  assert.equal(byId(entries, "account:switch"), undefined, "with another account saved there is no extra row");
  const lone = build({ accounts: [{ name: "Main", address: "0x1111111111111111111111111111111111111111" }] }).entries;
  const none = byId(lone, "account:switch");
  assert.equal(none.label, "Switch Account");
  assert.equal(none.disabled, "no other account saved: add one in Setup");
  assert.equal(none.quiet, true, "it is found by a search, not listed among the commands nothing typed shows");
  assert.equal(first(lone, "switch account"), "account:switch");
  assert.ok(arrange(lone, "account", []).some((entry) => entry.id === "account:switch"));
  assert.ok(!arrange(lone, "", []).some((entry) => entry.id === "account:switch"));
  // no account saved at all
  assert.equal(byId(build({ accounts: [], account: null }).entries, "account:switch").label, "Switch Account");
});

test("Open Setup, and a row for each of the five tabs, each opening Setup on its tab", () => {
  const { entries, calls } = build();
  assert.equal(byId(entries, "setup").label, "Open Setup");
  byId(entries, "setup").run();
  assert.deepEqual(calls.at(-1), ["setup"]);
  assert.deepEqual(SETUP_TABS.map((tab) => tab.label), ["Account & Mode", "Risk & Execution", "Hotkeys", "Workspace", "Feeds & MCP"]);
  for (const tab of SETUP_TABS) {
    const row = byId(entries, `setup:tab:${tab.id}`);
    assert.equal(row.label, `Setup: ${tab.label}`);
    assert.equal(row.group, "Setup");
    row.run();
    assert.deepEqual(calls.at(-1), ["setupOn", tab.id]);
    assert.equal(first(entries, `setup: ${tab.label.toLowerCase()}`), `setup:tab:${tab.id}`, tab.label);
  }
  for (const [query, tab] of [["setup: account", "account"], ["setup risk", "risk"], ["setup hotkeys", "hotkeys"], ["setup workspace", "workspace"], ["setup feeds", "feeds"], ["setup mcp", "feeds"]]) {
    assert.ok(arrange(entries, query, []).slice(0, 3).some((entry) => entry.id === `setup:tab:${tab}`), `"${query}" finds the ${tab} tab`);
  }
});

test("Reset chart is found first for 'reset' and 'reset chart'; the workspace's reset keeps its own words", () => {
  const { entries } = build();
  assert.equal(byId(entries, "chart:reset").label, "Reset chart scale");
  assert.equal(first(entries, "reset"), "chart:reset");
  assert.equal(first(entries, "reset chart"), "chart:reset");
  assert.equal(first(entries, "res"), "chart:reset");
  assert.ok(arrange(entries, "reset", []).slice(0, 4).some((entry) => entry.id === "workspace:reset"), "Reset workspace is the next row");
});

test("Flatten All asks first and is found by flatten, close all and panic", () => {
  const { entries, calls } = build();
  const row = byId(entries, "flatten-all");
  assert.equal(row.tone, "ask");
  assert.match(row.hint, /^asks first/);
  row.run();
  assert.deepEqual(calls, [["flatten"]], "the row opens the confirmation (src/components/RiskControls.tsx); nothing that sends is called");
  for (const query of ["flatten", "flatten all", "close all", "close a", "panic", "flat"]) assert.equal(first(entries, query), "flatten-all", query);
});

test("Toggle Tilt Guard: Off turns Soft on, Soft turns it off, a Hard guard is a disabled row with the core's words", () => {
  const off = build({ tilt: tiltToggle(tiltView({ config: { daily_max_loss_usd: 50 } }), NOW) });
  const row = byId(off.entries, "tilt-toggle");
  assert.equal(row.label, "Toggle Tilt Guard on (soft)");
  assert.equal(row.group, "Risk");
  assert.equal(row.disabled, undefined);
  row.run();
  assert.deepEqual(off.calls, [["tiltMode", "soft"]]);
  const soft = build({ tilt: tiltToggle(tiltView({ mode: "soft", config: { mode: "soft", daily_max_loss_usd: 50 } }), NOW) });
  assert.equal(byId(soft.entries, "tilt-toggle").label, "Toggle Tilt Guard off");
  byId(soft.entries, "tilt-toggle").run();
  assert.deepEqual(soft.calls, [["tiltMode", "off"]]);
  // Hard: the row is there, says why, and run does nothing
  const hard = build({ tilt: tiltToggle(tiltView({ mode: "hard", config: { mode: "hard", daily_max_loss_usd: 50 } }), NOW) });
  const stuck = byId(hard.entries, "tilt-toggle");
  assert.equal(stuck.label, "Toggle Tilt Guard");
  assert.match(stuck.disabled, /^a hard Tilt Guard is not turned off from the palette/);
  stuck.run();
  assert.deepEqual(hard.calls, [], "it never reaches the core");
  // a hard lock running: the core's own refusal words
  const lock = { kind: "loss_streak", reason: "3 losing trades in a row", since_ms: NOW - 60_000, until_ms: NOW + 754_000, left_ms: 754_000, enforced: true };
  const locked = build({ tilt: tiltToggle(tiltView({ mode: "hard", config: { mode: "hard", max_consecutive_losses: 3 }, lock }), NOW) });
  assert.equal(byId(locked.entries, "tilt-toggle").disabled, "Tilt Guard is locked for 12:34 more: the mode can be tightened, not loosened, until the lock ends");
  // "tilt" goes to a row that can be acted on: the toggle while it works, the settings while it does not
  assert.equal(first(off.entries, "tilt"), "tilt-toggle");
  assert.equal(first(soft.entries, "tilt"), "tilt-toggle");
  assert.equal(first(hard.entries, "tilt"), "tilt-guard", "a Hard guard's toggle does not lead: Tilt Guard settings does");
  assert.equal(first(locked.entries, "tilt"), "tilt-guard");
  for (const query of ["tilt guard", "discipline", "toggle tilt", "revenge"]) assert.ok(arrange(off.entries, query, []).some((entry) => entry.id === "tilt-toggle" || entry.id === "tilt-guard"), query);
  // before the desk has said, or from an engine without the guard: a disabled row that says so; absent from a pop-out
  assert.match(byId(build({ tilt: tiltToggle(null, NOW) }).entries, "tilt-toggle").disabled, /waiting for the desk/);
  assert.equal(byId(build({ tilt: null }).entries, "tilt-toggle"), undefined);
  assert.equal(byId(build({ popout: "chart" }).entries, "tilt-toggle"), undefined);
});

test("the Toxicity Guard row carries the tag 'Experimental - off by default' and says the A/B run showed no clear edge", () => {
  assert.equal(TOXICITY_TAG, "Experimental - off by default");
  const off = byId(build().entries, "guard:toxicity");
  assert.equal(off.label, "Smart Maker: turn the Toxicity Guard on");
  assert.equal(off.hint, "Experimental - off by default");
  assert.match(off.title, /Toxicity Guard \(Experimental - off by default\): steps back on one-sided flow/);
  assert.match(off.title, /the A\/B run did not show a clear edge/);
  const on = byId(build({ flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: true, adaptive: false } }).entries, "guard:toxicity");
  assert.equal(on.hint, "now on · Experimental - off by default");
  for (const query of ["toxicity", "experimental", "vpin"]) assert.ok(arrange(build().entries, query, []).some((entry) => entry.id === "guard:toxicity"), query);
});

test("a row that cannot run is listed with its reason, and arrange keeps it in place", () => {
  const { entries } = build({ coin: "", name: "", hasPosition: false });
  const row = byId(entries, "order:maker:buy");
  assert.equal(row.disabled, "no market selected");
  assert.ok(arrange(entries, "smart maker", []).some((entry) => entry.id === "order:maker:buy"), "found while it is off");
  assert.ok(arrange(entries, "", []).some((entry) => entry.id === "order:maker:buy"), "listed while it is off");
});

test("the search over every command and 700 markets fits a frame, from the first keystroke", (t) => {
  // the limits (50, 8 and 8 ms) are held as they stand on the gate machine (KERF_TIMED_TESTS=1) and times the slowness of this machine anywhere
  // else (a fixed probe in this process, before and after; timed.mjs)
  const slowBefore = slownessNode();
  const { entries } = build();
  const rows = marketEntries(markets(700), async () => {});
  const all = [...entries, ...rows];
  assert.ok(all.length > 850, `${all.length} rows`);
  const queries = ["l", "li", "liv", "live", "unl", "account", "setup", "reset", "tilt", "flat", "buy market", "cls", "toxg", "reveres", "setup risk", "5m", "coin12", "t99", "zzzz", "k", "xyz:t7"];
  // the first keystroke builds the text of every row once: that is the dearest one
  const firstKey = [];
  for (const query of queries.slice(0, 3)) {
    const fresh = [...build().entries, ...marketEntries(markets(700), async () => {})];
    const started = performance.now();
    arrange(fresh, query, []);
    firstKey.push(performance.now() - started);
  }
  // a generous bound (a frame is 16.7 ms): the keystroke after it is a fraction of it, this one has to be well inside it
  const slow = Math.max(slowBefore, slownessNode());
  for (const ms of firstKey) assert.ok(ms < allowed(50, slow), `the first keystroke over ${all.length} rows took ${ms.toFixed(1)} ms (${modeLine(slow)})`);
  for (const query of queries) arrange(all, query, []);
  const started = performance.now();
  let rounds = 0;
  for (let round = 0; round < 8; round += 1) {
    for (const query of queries) {
      arrange(all, query, ["tab:radar"]);
      rounds += 1;
    }
  }
  const each = (performance.now() - started) / rounds;
  const slowNow = Math.max(slow, slownessNode());
  t.diagnostic(`first keystroke ${firstKey.map((ms) => ms.toFixed(1)).join(", ")} ms, ${each.toFixed(2)} ms a keystroke (${modeLine(slowNow)})`);
  assert.ok(each < allowed(8, slowNow), `a keystroke over ${all.length} rows took ${each.toFixed(2)} ms: it has to fit a frame (16 ms) with room for the page`);
  // nothing typed lists every command, and the browse list is as cheap
  const browse = performance.now();
  for (let i = 0; i < 20; i += 1) arrange(all, "", ["tab:radar"]);
  assert.ok((performance.now() - browse) / 20 < allowed(8, slowNow), "the list nothing typed shows");
});
