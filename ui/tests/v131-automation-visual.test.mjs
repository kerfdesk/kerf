// The simple AUTOMATION of v1.3.1 (look-131, part I) in a real browser on the simulated core: four pages, each answers one question; what few people change is
// folded and nothing is lost. The behaviour of the tables, the proposals and the editor is in v130-automation-visual.test.mjs.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { skip, startDesk } from "./desk-page.mjs";

const SIZES = [[1280, 720], [1440, 900], [855, 893]];
let desk;
before(async () => {
  if (!skip) desk = await startDesk("v131-automation");
});
after(async () => {
  await desk?.stop();
});

const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
async function open(page = "rules", [width, height] = SIZES[1], options = {}) {
  await desk.open({ width, height, desk: "modes", labs: false, ...options });
  await desk.key("F4", { windowsVirtualKeyCode: 115 });
  await wait(() => document.querySelector("[data-desk-automation]") !== null, "AUTOMATION");
  if (page !== "rules") await click(`[data-desk-page="${page}"]`);
  await wait((id) => document.querySelector("[data-desk-automation]")?.dataset.deskAutomation === id, page, [page]);
  await desk.frame();
}
const sent = async (path) => (await desk.requests(path)).length;

test("RULES, no rule yet: four ready ones, one lime button, whole at every size", { skip }, async () => {
  for (const size of SIZES) {
    await open("rules", size);
    assert.match(await desk.text("[data-rules-empty]"), /When this happens, do that/);
    assert.equal(await desk.count("[data-rule-example]"), 4);
    assert.match(await desk.text("[data-rules-empty]"), /16 things to watch, 7 things to do/);
    assert.equal(await desk.count("[data-desk-automation] .btn-lime"), 1, "one main button");
    await desk.probe(`RULES, empty, ${size.join("x")}`, "[data-desk-automation]");
  }
  assert.deepEqual(desk.page.errors, []);
});

test("RULES: Use this opens the editor filled in, nothing is sent before Add rule, and one press adds one rule", { skip }, async () => {
  for (const [id, name] of [["price", "BTC above a price"], ["loss", "Close at a loss of $50"], ["jump", "BTC jump: pull my limit orders"], ["whale", "Whale buys BTC"]]) {
    await open("rules", SIZES[1], { coin: "BTC" });
    await desk.clearRequests();
    await click(`[data-rule-example="${id}"] button`);
    await wait(() => document.querySelector("[data-rule-editor]") !== null, "the editor");
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-rule-editor] input[aria-label="Rule name"]').value), name);
    assert.equal(await sent("/api/rules/save"), 0, "opening it sends nothing");
    assert.equal(await desk.exists("[data-editor-problems]"), false);
    await desk.probe(`the editor of ${id}`, "[data-rule-editor] .modal-body");
    await desk.press("^Add rule$", "[data-rule-editor]");
    await wait(() => document.querySelector("[data-rule-editor]") === null, "saved and closed");
    assert.equal(await sent("/api/rules/save"), 1, `${id}: one press, one rule`);
    await wait(() => document.querySelectorAll("[data-rule-row]").length === 1, "its row");
  }
  assert.deepEqual(desk.page.errors, []);
});

test("RULES: a Smart Maker with no stop, as the editor leaves it, is a row of the page that can be read, opened and removed", { skip }, async () => {
  await open("rules", SIZES[1], { coin: "ETH" });
  await desk.post("/api/rules/save", { rule: { name: "opens", enabled: true, coin: "ETH", match: "all", triggers: [{ kind: "price_above", px: 1 }], actions: [{ kind: "smart_maker", side: "buy", usd: 12, offset_ticks: 0, reduce_only: false }, { kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: 15, live: false } });
  await wait(() => document.querySelector("[data-rule-row]") !== null || /failed/.test(document.body.innerText), "its row");
  assert.doesNotMatch(await desk.text("[data-desk-automation]"), /failed|null/);
  await click("[data-rule-row]");
  await wait(() => document.querySelector("[data-rule-detail]") !== null, "the rule's card");
  assert.doesNotMatch(await desk.text("[data-rule-detail]"), /null/);
  await desk.press("^Remove$", "[data-rule-detail]");
  await desk.press("^Remove$", ".modal");
  await wait(() => document.querySelector("[data-rule-row]") === null, "the rule gone");
  assert.deepEqual(desk.page.errors, []);
});

test("RULES on ETH: the ready rule is ETH's, at a price near its own; another market takes the name, the text and the price with it; no Live in a rule that sends no order", { skip }, async () => {
  await open("rules");
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(4);
  await wait(() => /ETH goes above a price/.test(document.querySelector('[data-rule-example="price"]')?.innerText ?? ""), "the card of ETH");
  await click('[data-rule-example="price"] button');
  await wait(() => document.querySelector("[data-rule-editor]") !== null, "the editor");
  const form = () =>
    desk.page.evaluate(() => {
      const at = (label) => document.querySelector(`[data-rule-editor] input[aria-label="${label}"]`);
      const mark = (coin) => window.__KERF_SANDBOX__.desk().marketsMessage().markets.find((m) => m.coin === coin)?.mark ?? null;
      const text = at("Text");
      return { name: at("Rule name").value, coin: at("Market the rule watches").value, px: Number(at("Price").value), text: text.value, cut: text.scrollWidth > text.clientWidth + 1, live: document.querySelector("[data-rule-live-switch]") !== null, eth: mark("ETH"), btc: mark("BTC") };
    });
  const eth = await form();
  assert.deepEqual([eth.name, eth.coin, eth.text], ["ETH above a price", "ETH", "ETH is above the price"]);
  assert.ok(eth.px > eth.eth && eth.px < eth.eth * 1.03, `near the price of now: ${eth.px} at ${eth.eth}`);
  assert.equal(eth.cut, false, "the text reads whole");
  assert.equal(eth.live, false, "a rule that only tells has no Live");
  await desk.typeInto('[data-rule-editor] input[aria-label="Market the rule watches"]', "BTC");
  await desk.frame();
  const btc = await form();
  assert.deepEqual([btc.name, btc.coin, btc.text], ["BTC above a price", "BTC", "BTC is above the price"]);
  assert.ok(btc.px > btc.btc && btc.px < btc.btc * 1.03, `near the price of now: ${btc.px} at ${btc.btc}`);
  // a rule that closes a position sends orders: there Live is asked
  await desk.press("^Cancel$", "[data-rule-editor]");
  await click('[data-rule-example="loss"] button');
  await wait(() => document.querySelector("[data-rule-live-switch]") !== null, "Live in a rule that sends an order");
  assert.deepEqual(desk.page.errors, []);
});

test("STRATEGIES: after a test on history the line under the code says there are no errors, not Press Check", { skip }, async () => {
  await open("script");
  await wait(() => /Press Check/.test(document.querySelector("[data-script-status]")?.innerText ?? ""), "a script nobody checked");
  await desk.press("^Run the test$", "[data-backtest]");
  await wait(() => document.querySelector("[data-backtest-report]") !== null, "the result");
  assert.match(await desk.text("[data-script-status]"), /No errors/);
  assert.deepEqual(desk.page.errors, []);
});

test("AI ASSISTANT: a test proposal switches Propose on, and what the demo made up is called an example", { skip }, async () => {
  await open("agent");
  await wait(() => document.querySelector("[data-ai-first] [data-proposals-test]") !== null, "the first screen");
  await click("[data-ai-first] [data-proposals-test]");
  await wait(() => document.querySelector("[data-proposals-pending]") !== null, "the proposal that waits");
  assert.match(await desk.text('[data-kit-card="connection"]'), /Propose orders each one waits here for your Confirm/);
  assert.equal(await desk.exists('[data-connect-switch="propose"][aria-checked="true"], [data-connect-switch="propose"] [aria-checked="true"]'), true);
  await wait(() => /example: made-up assistants/.test(document.querySelector('[data-kit-card="agent-scorecard"]')?.innerText ?? ""), "the table called an example");
  assert.doesNotMatch(await desk.text("[data-desk-automation]"), /No assistant yet/);
  assert.deepEqual(desk.page.errors, []);
});

test("RULES, the editor: nothing is red before the first press; the settings few people change are one line with their values", { skip }, async () => {
  await open("rules");
  await click("[data-rule-new]");
  await wait(() => document.querySelector("[data-rule-editor]") !== null, "the editor");
  assert.equal(await desk.exists("[data-editor-problems]"), false, "an empty form is not a mistake");
  assert.equal(await desk.exists("[data-editor-limits]"), false, "folded");
  assert.match(await desk.text("[data-editor-more]"), /More settings 60 s between fires · at most 4 fires an hour · all triggers must be true/);
  await desk.press("^Add rule$", "[data-rule-editor]");
  await wait(() => document.querySelector("[data-editor-problems]") !== null, "what is missing");
  assert.match(await desk.text("[data-editor-problems]"), /Name: give the rule a name/);
  assert.equal(await sent("/api/rules/save"), 0);
  await click('[data-fold-toggle="rule-more"]');
  await wait(() => document.querySelector("[data-editor-limits]") !== null, "the fold open");
  assert.match(await desk.text("[data-editor-limits]"), /Cooldown.*Fires an hour, at most.*Triggers must be/);
  assert.doesNotMatch(await desk.text("[data-editor-limits]"), /Most it may send/, "nothing of this rule is counted against it");
  assert.deepEqual(desk.page.errors, []);
});

const palette = async (words) => {
  await desk.palette(words);
  await desk.key("Enter");
};
const net = () => wait(() => document.querySelector("[data-test-net]") !== null, "the result of the test");

test("STRATEGIES: the page is there with Labs off, an example that trades is open, and the three steps go forward", { skip }, async () => {
  for (const size of SIZES) {
    await open("script", size);
    await wait(() => document.querySelectorAll("[data-library-item]").length >= 6, "the examples");
    assert.equal(await desk.exists("[data-labs-placeholder]"), false, "no page that says to switch something on");
    assert.match(await desk.page.evaluate(() => document.querySelector("[data-desk-page-labs]").title), /Labs/);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-library-item]")].slice(0, 3).map((b) => [b.dataset.libraryItem, /^trades/.test(b.innerText.split("\n")[1])])), [["ema_cross", true], ["rsi_reversion", true], ["rsi", false]]);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-library-item="rsi_reversion"]').getAttribute("aria-pressed")), "true", "the example every button under it can run (L-9)");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-strategy-steps]").dataset.strategySteps), "2", "written, not tested yet");
    assert.equal(await desk.count("[data-desk-automation] .btn-lime"), 1, "one main button");
    await click("[data-strategy-test-run]");
    await net();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-strategy-steps]").dataset.strategySteps), "3");
    assert.match(await desk.text("[data-backtest-report]"), /^[+−-]?\$[\d,.]+\s+(after|with) \$[\d,.]+ of f/);
    await desk.probe(`STRATEGIES, tested, ${size.join("x")}`, "[data-desk-automation]");
  }
  assert.equal(await desk.exists("[data-replay-lab]"), false, "the L2 Replay Lab is in Review");
  assert.deepEqual(desk.page.errors, []);
});

test("STRATEGIES: one press of Run the test is one request, with the bars and the money on the page; a changed script says that it is not the one tested", { skip }, async () => {
  await open("script", SIZES[1], { coin: "BTC" });
  await wait(() => document.querySelector('[data-library-item="rsi_reversion"][aria-pressed="true"]') !== null, "the example");
  await desk.clearRequests();
  await desk.press("^1000$", "[data-backtest]");
  await click("[data-strategy-test-run]");
  await net();
  const asked = await desk.requests("/api/script/backtest");
  assert.equal(asked.length, 1);
  assert.deepEqual([asked[0].body.coin, asked[0].body.bars, asked[0].body.config.initial_equity], ["BTC", 1000, 1000]);
  await click('[data-library-item="ema_cross"]');
  await wait(() => /changed since this test/.test(document.querySelector("[data-backtest-report]")?.innerText ?? ""), "the note");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-strategy-steps]").dataset.strategySteps), "2");
  assert.deepEqual(desk.page.errors, []);
});

test("STRATEGIES: Check finds the line of a mistake, and says what a good script does", { skip }, async () => {
  await open("script");
  await wait(() => document.querySelector('[data-library-item="rsi_reversion"][aria-pressed="true"]') !== null, "the example");
  await click("[data-script-check]");
  await wait(() => /No errors/.test(document.querySelector("[data-script-status]").innerText), "No errors");
  assert.match(await desk.text("[data-script-status]"), /No errors\s+3 lines on the chart, \d+ entr(y|ies), \d+ exits? in \d+ bars/);
  await desk.page.evaluate(() => {
    const field = document.querySelector("[data-script-editor] textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "let a = close\nplot_line(");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // (a button that has just answered takes no second press for a moment: src/pressGuard.ts)
  await sleep(700);
  await click("[data-script-check]");
  await wait(() => document.querySelector("[data-script-error]") !== null, "the mistake");
  assert.match(await desk.text("[data-script-error]"), /^Line \d+: /);
  assert.deepEqual(desk.page.errors, []);
});

test("STRATEGIES: Put on the chart shows the chart with the script; Let it propose orders opens on Propose and starts nothing by itself", { skip }, async () => {
  await open("script");
  await wait(() => document.querySelector('[data-library-item="rsi_reversion"][aria-pressed="true"]') !== null, "the example");
  await desk.clearRequests();
  await click("[data-strategy-open]");
  await wait(() => document.querySelector("[data-strategy-dialog]") !== null, "the dialog");
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-strategy-dialog] [aria-label="Mode of the strategy"] button')].find((b) => b.getAttribute("aria-pressed") === "true").textContent.trim()), "Propose");
  assert.equal(await sent("/api/script/strategy/start"), 0);
  await desk.key("Escape", { windowsVirtualKeyCode: 27 });
  await wait(() => document.querySelector("[data-strategy-dialog]") === null, "closed");
  await click("[data-strategy-chart]");
  await wait(() => document.querySelector("[data-desk-trading]") !== null, "Trading");
  await wait(() => /Back to the average/.test(document.querySelector('[data-panel-kind="chart"]')?.innerText ?? ""), "the script on the chart, with Labs off");
  assert.deepEqual(desk.page.errors, []);
});

test("the names of 1.3.0's pages lead to where they are now: from the palette and from saved settings", { skip }, async () => {
  for (const [saved, page] of [["backtest", "script"], ["mcp", "agent"], ["script", "script"]]) {
    await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { desk: { v: 1, shell: "modes", mode: "automation", automation: saved } } }) } });
    await wait((id) => document.querySelector("[data-desk-automation]")?.dataset.deskAutomation === id, `${saved} opens ${page}`, [page]);
  }
  for (const [words, page] of [["backtest", "script"], ["kerf script", "script"], ["agent", "agent"], ["mcp & api", "agent"]]) {
    await open("rules");
    await palette(words);
    await wait((id) => document.querySelector("[data-desk-automation]")?.dataset.deskAutomation === id, `"${words}" opens ${page}`, [page]);
  }
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-fold-toggle="ai-dev"]').getAttribute("aria-expanded")), "true", "MCP & API opens its fold");
});

test("the palette's Open price alerts opens them, on every page", { skip }, async () => {
  for (const page of ["rules", "basket"]) {
    await open(page);
    await palette("open price alerts");
    await wait(() => document.querySelector('[data-tab-window="alerts"]') !== null, "the window of price alerts");
    await desk.probe("price alerts", "[data-tab-window]");
    await desk.key("Escape", { windowsVirtualKeyCode: 27 });
    await wait(() => document.querySelector("[data-tab-window]") === null, "closed");
  }
  assert.deepEqual(desk.page.errors, []);
});

const propose = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);
const settings = (patch) => desk.page.evaluate((p) => window.__KERF_SANDBOX__.post("/api/proposals/settings", p), patch);

test("AI ASSISTANT, nobody connected: it begins with what an assistant can do, and what to press; whole at every size", { skip }, async () => {
  for (const size of SIZES) {
    await open("agent", size);
    await wait(() => document.querySelector("[data-ai-first]") !== null, "the first screen");
    assert.match(await desk.text("[data-ai-first]"), /It reads.*It proposes.*It never gets your key It can't withdraw/);
    assert.match(await desk.text("[data-ai-never]"), /It never gets your key\. It can't withdraw\./);
    assert.equal(await desk.count("[data-desk-automation] .btn-lime"), 1, "one main button");
    await desk.probe(`AI ASSISTANT, first, ${size.join("x")}`, "[data-desk-automation]");
  }
  // the desk's own test of the connection is not an assistant
  await click("[data-connect-test]");
  await wait(() => document.querySelector("[data-connect-result]") !== null, "the test");
  await desk.run(3);
  assert.equal(await desk.exists("[data-ai-first]"), true);
  await desk.press("^Turn on$", "[data-ai-first]");
  await wait(() => document.querySelector("[data-ai-turn-on]") === null, "turned on");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-desk-automation] .btn-lime").innerText), /Copy the text/);
  await desk.clearRequests();
  await desk.press("^Send a test proposal$", "[data-ai-first]");
  await wait(() => document.querySelector("[data-proposals-pending] [data-proposal-row]") !== null, "the test proposal waits");
  assert.equal(await sent("/api/proposals/simulate"), 1);
  assert.deepEqual(desk.page.errors, []);
});

test("AI ASSISTANT: Propose orders switched off while a proposal waits: the words say that it can still be confirmed, and it is still there", { skip }, async () => {
  await open("agent");
  const words = () => desk.text('[data-connect-switch="propose"]');
  await desk.press("^Send a test proposal$");
  await wait(() => document.querySelector("[data-proposals-pending] [data-proposal-row]") !== null, "the test proposal waits");
  await click('[data-connect-switch="propose"] [role="switch"], [data-connect-switch="propose"][role="switch"]');
  await wait(() => /off:/.test(document.querySelector('[data-connect-switch="propose"]')?.innerText ?? ""), "switched off");
  assert.match(await words(), /off: no new ones\. What waits here can still be confirmed/);
  assert.equal(await desk.count("[data-proposals-pending] [data-proposal-row]"), 1);
  assert.deepEqual(desk.page.errors, []);
});

test("AI ASSISTANT: the words are true with Auto-confirm on: what goes out by itself and up to how much, in amber", { skip }, async () => {
  await open("agent");
  assert.match(await desk.text("[data-ai-first]"), /Nothing is sent before that/);
  await settings({ auto_confirm_paper: true });
  await wait(() => /Auto-confirm is on/.test(document.querySelector("[data-ai-first]")?.innerText ?? ""), "the first screen says it");
  assert.match(await desk.text("[data-ai-first]"), /a paper order up to \$100 goes out by itself, at most \$500 an hour\. An order that closes a position has no limit/);
  await propose({ coin: "BTC", side: "buy", size_usd: 50, client: "research-agent", reason: "A reason." });
  await wait(() => document.querySelector("[data-ai-auto]") !== null, "the amber line over what waits");
  assert.doesNotMatch(await desk.text("[data-desk-automation]"), /nothing is sent until|waits here for your Confirm/i);
  assert.match(await desk.text("[data-proposals-history]"), /1 this week: 1 confirmed \(1 by itself\)/);
  assert.match(await desk.text('[data-connect-switch="propose"]'), /Auto-confirm is on|off: it can only read/);
  await settings({ max_usd_per_proposal: null, max_usd_per_hour: null });
  await wait(() => /of any size goes out by itself, with no limit an hour/.test(document.querySelector("[data-ai-auto]")?.innerText ?? ""), "no limit is said too");
  await settings({ auto_confirm_paper: false });
  await wait(() => /nothing is sent until you press Confirm/.test(document.querySelector('[data-kit-card="waiting"]')?.innerText ?? ""), "off again");
  assert.deepEqual(desk.page.errors, []);
});

test("AI ASSISTANT: of several that wait only the first has the lime Confirm; one press confirms one", { skip }, async () => {
  await open("agent");
  await propose({ coin: "BTC", side: "buy", size_usd: 20, client: "research-agent", reason: "One." });
  await propose({ coin: "ETH", side: "sell", size_usd: 20, client: "momentum", reason: "Two." });
  await wait(() => document.querySelectorAll("[data-proposals-pending] [data-proposal-confirm]:not(:disabled)").length === 2, "two wait");
  assert.equal(await desk.count("[data-desk-automation] .btn-lime"), 1);
  await sleep(1000);
  await desk.clearRequests();
  await click("[data-proposal-next] [data-proposal-confirm]");
  await wait(() => document.querySelectorAll("[data-proposals-pending] [data-proposal-row]").length === 1, "one left");
  assert.equal((await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => /\/confirm$/.test(r.path)).length)), 1);
  assert.deepEqual(desk.page.errors, []);
});

test("STRATEGIES: a message at the bottom right stands over the two last buttons, not on them", { skip }, async () => {
  for (const size of SIZES.slice(0, 2)) {
    await open("script", size);
    await wait(() => document.querySelector('[data-library-item="rsi_reversion"][aria-pressed="true"]') !== null, "the example");
    await desk.press("^Save$", "[data-desk-pages-bar]");
    await wait(() => document.querySelector("[data-script-naming]") !== null, "the name");
    await desk.press("^Save$", "[data-script-naming]");
    await wait(() => document.querySelector("[data-toast-id]") !== null, "the message");
    await desk.settled();
    const at = await desk.page.evaluate(() => ({ toast: document.querySelector("[data-toast-id]").getBoundingClientRect().bottom, row: document.querySelector("[data-strategy-run]").getBoundingClientRect().top }));
    assert.ok(at.toast <= at.row, `${size.join("x")}: ${JSON.stringify(at)}`);
  }
});

test("AI ASSISTANT: a double click whose second click comes late (a busy computer) does not confirm a large proposal", { skip }, async () => {
  await open("agent");
  await propose({ coin: "BTC", side: "buy", size_usd: 80, client: "research-agent", reason: "Large." });
  await wait(() => document.querySelector("[data-proposal-next] [data-proposal-confirm]:not(:disabled)") !== null, "it waits");
  await sleep(1000);
  await desk.clearRequests();
  const press = (detail) => desk.page.evaluate((d) => document.querySelector("[data-proposal-next] [data-proposal-confirm]").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: d })), detail);
  const confirms = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => /\/confirm$/.test(r.path)).length);
  await press(1);
  await sleep(900);
  await press(2);
  await sleep(100);
  assert.equal(await confirms(), 0, "the second click of the double sends nothing");
  await press(1);
  await sleep(100);
  assert.equal(await confirms(), 1, "a second press does");
});

test("RULES, + New rule beside other rules: the four ready ones and an empty form; a rule that closes shows no cap and the log says what it closed", { skip }, async () => {
  for (const size of SIZES) {
    await open("rules", size);
    await desk.post("/api/rules/save", { rule: { name: "First", enabled: false, coin: "BTC", match: "all", triggers: [{ kind: "price_above", px: 900000 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: false } });
    await wait(() => document.querySelectorAll("[data-rule-row]").length === 1, "the first rule");
    await click("[data-rule-new]");
    await wait(() => document.querySelectorAll("[data-rule-choose] [data-rule-example]").length === 4, "the ready ones");
    await desk.probe(`New rule, ${size.join("x")}`, "[data-rule-choose]");
    await click("[data-rule-blank]");
    await wait(() => document.querySelector("[data-rule-editor]") !== null, "an empty form");
    assert.equal(await desk.exists("[data-rule-choose]"), false);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-rule-editor] input[aria-label="Rule name"]').value), "");
    await desk.press("^Cancel$", "[data-rule-editor]");
    await click("[data-rule-new]");
    await click('[data-rule-choose] [data-rule-example="loss"] button');
    await wait(() => document.querySelector("[data-rule-editor]") !== null, "the rule of a loss");
    assert.doesNotMatch(await desk.text("[data-rule-editor]"), /Most it may send/);
    await desk.press("^Cancel$", "[data-rule-editor]");
  }
  // a rule that is true at once closes half of a position of the person's own
  await desk.post("/api/order/market", { coin: "SOL", is_buy: true, usd: 500 });
  await desk.post("/api/rules/save", { rule: { name: "Half off", enabled: true, coin: "SOL", match: "all", triggers: [{ kind: "price_above", px: 1 }], actions: [{ kind: "close_position", fraction: 0.5, maker: false }], cooldown_s: 3600, max_fires_per_hour: 1, max_notional_usd: null, live: false } });
  await desk.run(3);
  await wait(() => /closed [\d.]+ SOL at [\d.,]+ \(\$[\d.]+\)/.test(document.querySelector("[data-desk-automation]")?.innerText ?? ""), "what was closed, and at what price");
  assert.deepEqual(desk.page.errors, []);
});

test("RULES: a market where a bot holds the position is said in the form, and a whale smaller than X-Ray keeps is refused with the reason", { skip }, async () => {
  // grid-eth, a paper bot of the demo, holds ETH; the position on ETH is the larger one, the one on SOL is the person's own
  await open("rules", SIZES[1], { coin: "BTC", query: "&bots=1" });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 2000 });
  await desk.post("/api/order/market", { coin: "SOL", is_buy: true, usd: 300 });
  await desk.run(3);
  await click('[data-rule-example="loss"] button');
  await wait(() => document.querySelector("[data-rule-editor]") !== null, "the editor");
  const coin = await desk.page.evaluate(() => document.querySelector('[data-rule-editor] input[aria-label="Market the rule watches"]').value);
  assert.equal(coin, "SOL", "the card is about the person's own position");
  assert.equal(await desk.exists("[data-editor-bot-holds]"), false);
  await desk.page.evaluate((to) => {
    const field = document.querySelector('[data-rule-editor] input[aria-label="Market the rule watches"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, to);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, "ETH");
  await wait(() => /^grid-eth, a bot, holds the position on ETH\. This rule closes the whole position/.test(document.querySelector("[data-editor-bot-holds]")?.innerText ?? ""), "whose position it is");
  await desk.probe("the notice of a bot's position", "[data-rule-editor] .modal-body");
  await desk.press("^Cancel$", "[data-rule-editor]");

  await click('[data-rule-example="whale"] button');
  await wait(() => /KERF sees trades from \$/.test(document.querySelector("[data-editor-prints]")?.innerText ?? ""), "what X-Ray keeps");
  assert.deepEqual(desk.page.errors, []);
});
