// No button is lost in the new look (owner, 23.12): every control that stood on the 26 screens and menus of 1.3.0-rc (tests/fixtures/v131-inventory.json,
// read off the page before the look changed) is on the same screen, or one press from it. The words are compared without case and without figures; a control
// is known by its text, its label or its hint. What was renamed or left the desk on purpose is written here, with the reason.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

const INVENTORY = JSON.parse(readFileSync(new URL("./fixtures/v131-inventory.json", import.meta.url), "utf8"));

/** the words of 1.3.0-rc: the words now */
const RENAMED = {
  "tilt off": "tilt guard off",
  standard: "layout standard",
  "btc #": "market btc: choose another",
  "show one chart now": "show one chart",
  // Trading (part V): the switch of the book says a sentence, the unit of the size is a word, the price of the order both ways is two cards, and the button
  // names the order alone (the card that is chosen says how it goes)
  "#-click off": "#-click is off",
  $: "usd",
  "smart maker # · # s taker now # ·": "smart maker about # s costs #",
  // the tabs of the ticket say what they do: Smart Maker and Market (a newcomer looks for Market and Limit)
  maker: "smart maker",
  taker: "market",
  "buy # btc · # maker": "buy # btc",
  "+ connect a bot": "connect a bot",
  // one name for a panel everywhere (windows, part B): Order book, Order, Positions
  "dom open the order book and the price ladder": "order book open the order book and the price",
  "order entry open smart maker, ladders, passi": "order open smart maker, ladders, passive",
  "positions & orders open positions, open orde": "positions open positions, open orders",
  "save layout as… your own, kept on this machi": "save layout as…",
  // Clean is the chart and the order form alone (the strip, part I): its card and its command say so
  "clean a big chart with the order book beside": "clean only the chart and order",
  "layout: clean the chart large, the book besi": "layout: clean only the chart and order",
  "hotkeys (?)": "hotkeys",
  // the pages of Review say what they answer (look-131, simple pages)
  "review mode f# · cost, journal, analytics, r": "review mode f# · results, costs, journal",
  "open analytics alt+a · equity, calendar, met": "open results alt+a · equity, calendar",
  "open the basket order # to # legs · one tota": "open the basket order # to # markets",
  "switch to edge radar": "open edge radar",
  "switch to pairs / spread": "open pairs / spread",
  "›switch to smart maker & ladder": "open smart maker & ladder",
  "switch to smart maker & ladder": "open smart maker & ladder",
  "switch to hip# guard": "open hip# guard",
  "slide the markets over the grid alt+m": "show markets",
  "slide x-ray over the grid alt+x": "show x-ray",
  "slide the whale dossier over the grid alt+w": "show the whale dossier",
  "slide top traders over the grid alt+t": "show top traders",
  "slide perp pulse over the grid alt+u": "show perp pulse",
  "setup: default size mode and risk $ risk & e": "setup: order size to start with",
  "setup: max notional of a hotkey order risk &": "setup: largest hotkey order",
  "setup: auto-be defaults risk & execution": "setup: breakeven stop",
  "setup: trailing defaults risk & execution": "setup: trailing stop",
  "search every setting: leverage, agent key, d": "find a setting: leverage, agent key, text size",
  advanced: "all settings",
  // one word for the panel (owner 23.12): Order, not the ticket
  "standard chart, book and order ticket; posit": "standard chart, book and order",
  "focus mode chart, book and ticket take the w": "focus mode chart, book and order take",
  "trading mode f# · chart, book, ticket, posit": "trading mode f# · chart, book, order",
  "focus mode f# · chart, book and ticket on th": "focus mode f# · chart, book and order",
  "layout: standard chart, book, ticket; the st": "layout: standard chart, book, order",
  // Connect a bot (bots, part G): a row's button makes the bot, and the TypeScript client is a tab behind Get the address
  "create bot": "copy the text",
  // the first screen of Connect a bot (part I): the quickstart is a button beside "See the fees"
  "read the quickstart": "quickstart",
  "ts sdk": "typescript",
  // Automation is four pages (owner 23.12, part I): Rules, Strategies (KERF Script and Backtest), AI assistant (Agent and MCP & API), Basket
  "automation mode f# · kerf script, rules, age": "automation mode f# · rules, strategies",
  "kerf script": "strategies",
  backtest: "strategies",
  agent: "ai assistant",
  "mcp & api": "ai assistant",
  "p&l after fees": "result after fees",
  "▸ mcp:cursor": "night-desk: open the card",
  "▸ mcp:research-bot": "research-bot: open the card",
  "▸ mcp:momentum-gpt": "momentum: open the card",
  "https://app.hyperliquid.xyz/join/kerf ↗": "https://app.hyperliquid.xyz/join/kerf",
  // one name for one thing (newcomer, pass 2, H2): the panels that are pages of Review are called as the pages, Results and Replay, in the "+" of the
  // bottom panel too; and the search opens the Replay page of Review (K: "replay" finds it), not a tab of the classic desk's bottom
  "replay lab + add record a real book, replay": "replay + add record a real book, replay",
  "analytics + add your p&l, drawdown and execu": "results + add your p&l, drawdown and execu",
  "open replay lab l# replay lab: record the re": "open replay review: play a recorded market",
};
/** renamed on one screen only */
const RENAMED_ON = {
  // Review (look-131, simple pages): the pages say what they answer; two files are one Export button with a line each; eight filters are one list of sources
  "Review-Cost": { analytics: "results", "replay lab": "replay", csv: "costs csv" },
  "Review-Journal": { analytics: "results", "replay lab": "replay", manual: "by hand", "oid, market, rule": "find an order" },
  "Review-Analytics": { analytics: "results", "replay lab": "replay", "copy card": "share" },
  // AI assistant (part I): the switches in the person's words, each setting once ("Read-only" was "Agent proposals" the other way round)
  "Automation-Agent": { "[mcp server: off]": "read: on", "[read-only: on]": "propose orders: off", "[agent proposals: off]": "propose orders: off", "show config": "show the text" },
  "Automation-MCPAPI": { "[mcp server: off]": "read: on", "[read-only: on]": "propose orders: off", "[agent proposals: off]": "propose orders: off", "show config": "show the text" },
  "Automation-Basket": { "+ leg": "+ market", ioc: "now, at market" },
  "Review-ReplayLab": { analytics: "results", "replay lab": "replay", "record l#": "record" },
};
/** not a control any more: why */
const GONE = {
  "turn on labs modules": "Strategies opens whatever the Labs switch says (owner 23.12, part I): there is nothing to turn on; the switch itself is in Setup",
  "open setup": "the same screen that asked to turn Labs on; Setup is the gear of the bar",
  simulated: "the banner under the bar says that this is a sandbox",
  "arrange panels panels show their heads: drag": "every panel has its head all the time (windows, part B): there is no mode to turn on",
  "+ add panel… # panels, each with a line on": "Add panel is the Panels menu's, beside Layout (owner 23.12): a tile for each panel and the Panel gallery… button",
};

/** controls that stand only in a state this sandbox is not in (a verified agent, clients that have called): the desk still draws them there, from this source */
const IN_A_STATE = {
  // the month's arrows, when the range has another month
  "‹": ["../src/components/review/AnalyticsPage.tsx", 'aria-label="Previous month"'],
  "›": ["../src/components/review/AnalyticsPage.tsx", 'aria-label="Next month"'],
  "unlock & go live on mainnet": ["../src/setupSteps.ts", "Unlock & go live on mainnet"],
  "▸ the clients": ["../src/components/McpPanel.tsx", 'detailsLabel="The clients"'],
  "▸ the calls": ["../src/components/McpPanel.tsx", 'detailsLabel="The calls"'],
};

const norm = (s) =>
  s
    .toLowerCase()
    .replace(/[−-]?[$~]?\d[\d.,:]*[%kmb]?/g, "#")
    .replace(/\s+/g, " ")
    .trim();

/** every control on the page: its text, its label and its hint (or the ones in `scope`) */
const READ = `(() => {
  const out = [];
  for (const e of document.querySelectorAll('button, a[href], input, select, textarea, [role=tab], [role=switch], [role=menuitem], [role=menuitemradio], [role=option], [data-command]')) {
    const b = e.getBoundingClientRect();
    if (b.width < 4 || b.height < 4 || getComputedStyle(e).visibility === "hidden") continue;
    out.push(e.innerText || e.value || e.placeholder || "", e.placeholder || "", e.getAttribute("aria-label") || "", e.title || "");
    if (e.getAttribute("role") === "switch" || e.type === "checkbox") out.push((e.getAttribute("aria-label") || e.title || "") + ": " + (e.getAttribute("aria-checked") === "true" || e.checked ? "on" : "off"));
  }
  return out.filter(Boolean);
})()`;

const letters = (s) => s.replace(/[^a-z#$%+&?×⋯‹›]/g, "");
/** the wanted words (the inventory cut them at 44 to 60 letters) against what is there */
const isThere = (wanted, have) => {
  const want = letters(wanted.replace(/^\[|\]$/g, "").replace(/: (on|off)$/, ""));
  return want === "" || have.some((h) => h === want || (want.length >= 4 && h.startsWith(want)) || (want.length >= 12 && h.includes(want)));
};

const MAIN = "0x" + "1".repeat(40);
let desk;
before(async () => {
  if (!skip) desk = await startDesk("inventory");
});
after(async () => {
  await desk?.stop();
});

const read = async () => (await desk.page.evaluate(READ)).map((s) => letters(norm(s)));
const press = async (selector) => {
  const there = await desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el || el.getBoundingClientRect().width === 0) return false;
    el.click();
    return true;
  }, selector);
  await desk.settled();
  return there;
};
const close = async () => {
  await desk.key("Escape");
  await desk.settled();
};
/** what one press of each of these opens, read and closed again */
const onePress = async (selectors) => {
  const out = [];
  for (const selector of selectors) {
    if (!(await press(selector))) continue;
    out.push(...(await read()));
    await close();
  }
  return out;
};
/** the page with each of its folds opened, and what the buttons of a page that open a menu, a form or a dialog hold */
const unfolded = async () => {
  const out = [];
  // with nobody connected the AI assistant begins with how to connect one: a test proposal brings the page of a person who has one
  if (await press("[data-proposals-test]")) {
    await desk.run(4);
    out.push(...(await read()));
  }
  for (let round = 0; round < 3; round += 1) {
    const shut = await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-automation] [data-fold-toggle]")].filter((b) => b.getAttribute("aria-expanded") === "false").map((b) => b.dataset.foldToggle));
    if (shut.length === 0) break;
    for (const id of shut) await press(`[data-fold-toggle="${id}"]`);
    await desk.run(2);
    out.push(...(await read()));
  }
  out.push(...(await onePress(["[data-script-more]", "[data-strategy-open]"])));
  for (const selector of ["[data-library-all]", "[data-script-save]", "[data-strategy-test-run]"]) if (await press(selector)) {
    await desk.run(4);
    out.push(...(await read()));
  }
  return out;
};
const missing = (screen, have) => {
  const lost = [];
  for (const words of [...(screen.startsWith("menu") || screen.startsWith("ticket") || screen.startsWith("bottom") ? [] : INVENTORY.bar), ...INVENTORY[screen]]) {
    if (GONE[words]) continue;
    const state = IN_A_STATE[words];
    if (state && readFileSync(new URL(state[0], import.meta.url), "utf8").includes(state[1])) continue;
    if (!isThere(RENAMED_ON[screen]?.[words] ?? RENAMED[words] ?? words, have)) lost.push(words);
  }
  return lost;
};

const MENUS = {
  "menu-layout": ["[data-desk-layout-menu]"],
  // the palette, which a press on the market opened in 1.3.0-rc: the Search button of the bar has it now, and the market opens the list of markets
  "menu-market": ["[data-desk-search]"],
  "menu-mode": ["[data-mode-switch]"],
  "menu-account": ["[data-saved-accounts]", "[data-hdr-account]"],
  "menu-dots": ["[data-desk-more]"],
};

async function open() {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC", prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) } });
  // the accounts of the demo page the inventory was read on
  await desk.page.evaluate(
    (fields) => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => (message.t === "hello" ? { ...message, ...fields } : message);
      const core = box.desk();
      core.send(core.hello());
    },
    {
      account: MAIN,
      accounts: [{ name: "Simulated account", address: MAIN }, { name: "Example follower", address: "0x" + "2".repeat(40) }, { name: "Example hedge", address: "0x" + "3".repeat(40) }],
      account_role: { kind: "master" },
      agent: "0x" + "a".repeat(40),
      agent_approved: true,
    },
  );
  await desk.page.waitFor(() => document.querySelector("[data-hdr-account]")?.dataset.accountState === "ready", { what: "the account in the bar" });
  await desk.run(12);
  await desk.settled();
}

test("Trading, its menus and what they hold: every control is there", { skip }, async () => {
  await open();
  const lost = {};
  const page = await read();
  const more = await onePress(["[data-ticket-methods] [aria-haspopup]", "[data-chart-tools-more]"]);
  lost.trading = missing("trading", [...page, ...more]);
  for (const [screen, selectors] of Object.entries(MENUS)) lost[screen] = missing(screen, [...page, ...(await onePress(selectors))]);
  lost["ticket-more"] = missing("ticket-more", [...page, ...more]);
  lost["bottom-plus"] = missing("bottom-plus", await onePress([":is([data-panel-kind=positions], [data-bottom-panel]) [data-add-to-group]"]));
  assert.deepEqual(Object.fromEntries(Object.entries(lost).filter(([, l]) => l.length > 0)), {});
});

for (const [mode, prefix, pages] of [
  ["review", "Review", { analytics: "Analytics", cost: "Cost", journal: "Journal", replay: "ReplayLab" }],
  ["automation", "Automation", { script: ["KERFScript", "Backtest"], rules: "Rules", agent: ["Agent", "MCPAPI"], basket: "Basket" }],
])
  test(`${prefix}: every control of its pages is there`, { skip }, async () => {
    await open();
    await press(`[data-desk-mode="${mode}"]`);
    const lost = {};
    for (const [id, name] of Object.entries(pages)) {
      await press(`[data-desk-page="${id}"]`);
      await desk.run(4);
      await desk.settled();
      // what is folded is one press from the screen: the folds and the menus of the page are opened one after another and read
      const have = [...(await read()), ...(await onePress(["[data-hdr-account]"]))];
      if (mode === "automation") have.push(...(await unfolded()));
      else {
        await desk.page.evaluate(() => document.querySelectorAll('[data-fold-open="0"] [data-fold-toggle]').forEach((el) => el.click()));
        await desk.settled();
        have.push(...(await read()), ...(await onePress(["[data-analytics-export]", "[data-cost-export]", "[data-journal-source]"])));
      }
      for (const screen of [name].flat()) lost[screen] = missing(`${prefix}-${screen}`, have);
    }
    assert.deepEqual(Object.fromEntries(Object.entries(lost).filter(([, l]) => l.length > 0)), {});
  });

test("Bots and Setup: every control is there, the gear and the menu are in the bar on every screen", { skip }, async () => {
  await open();
  const lost = {};
  await press('[data-desk-mode="bots"]');
  await desk.run(4);
  // with no bot the Bots screen is Connect a bot itself (lead 23.12, part I): its head is the panel's name alone. The filters, Panels,
  // Pause all, Stop all and Connect a bot stand in the head once there is a bot, and are read then (below)
  const overview = await read();
  // Connect a bot is one question and one press (lead 23.12): what the dialog asked before Create stands where it is used. The
  // libraries are the tabs behind Get the address, the limits open from Set limits on the same screen, and the bot's markets and its
  // name are on its card, each one press from where the bot is
  const connect = [...overview];
  const waitFor = (selector, what) => desk.page.waitFor((s) => document.querySelector(s) !== null, { what, args: [selector] });
  assert.ok(await press('[data-bots-empty] [data-connect-press="code"]'), "Get the address");
  await waitFor('[data-connect-screen="code"] [role=tablist]', "the libraries");
  connect.push(...(await read()));
  assert.ok(await press("[data-connect-limits]"), "Set limits");
  await waitFor("[role=dialog] [data-limits-edit]", "the limits' fields");
  connect.push(...(await read()));
  assert.ok(await press("[data-connect-done]"), "Done");
  await waitFor("[data-bot-row]", "the bot in the list");
  // the first bot is there: the head has its filters and its buttons again
  await desk.run(2);
  overview.push(...(await read()));
  lost["Bots-Overview"] = missing("Bots-Overview", overview);
  // and Connect a bot of the head asks the same question in a dialog
  await desk.page.click(() => [...document.querySelectorAll("button")].find((b) => /connect a bot/i.test(b.innerText) && b.getBoundingClientRect().width > 0));
  await waitFor("[role=dialog] [data-connect-screen=ask]", "the dialog's question");
  connect.push(...(await read()));
  assert.ok(await press("[data-connect-done]"), "Close");
  await press("[data-bot-row]");
  await waitFor("[data-bot-card] [data-edit-markets]", "the bot's card");
  assert.ok(await press("[data-bot-card] [data-edit-markets]"), "the markets of the bot");
  await desk.run(2);
  connect.push(...(await read()));
  await close();
  assert.ok(await press("[data-bot-card] [data-rename-bot]"), "the name of the bot");
  await desk.run(2);
  connect.push(...(await read()));
  await close();
  lost["Bots-Connect"] = missing("Bots-Connect", connect);
  for (const mode of ["trading", "review", "automation", "bots"]) {
    await press(`[data-desk-mode="${mode}"]`);
    for (const part of ["[data-setup-gear]", "[data-desk-more]"]) assert.equal(await desk.exists(`[data-desk-bar] ${part}`), true, `${mode}: ${part}`);
  }
  await press("[data-desk-bar] [data-setup-gear]");
  for (const [id, name] of [["account", "Account"], ["risk", "Risk"], ["hotkeys", "Hotkeys"], ["workspace", "Workspace"], ["feeds", "Feeds"]]) {
    await press(`[data-setup-tab-button="${id}"]`);
    const basic = await read();
    // what Basic leaves out is one press away, in All settings
    await press('[data-setup-level] [data-level="advanced"]');
    await desk.run(2);
    lost[`Setup-${name}`] = missing(`Setup-${name}`, [...basic, ...(await read())]);
    await press('[data-setup-level] [data-level="basic"]');
  }
  assert.deepEqual(Object.fromEntries(Object.entries(lost).filter(([, l]) => l.length > 0)), {});
});
